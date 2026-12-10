/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 * @oncall react_native
 */

import {request} from '../run/http';
import {transformSync} from '@babel/core';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

/**
 * An app that loads a development bundle from Metro and keeps it up to date
 * over `/hot`, as React Native does: the canonical HMR client.
 *
 * The bundle runs in its own realm, with Metro's own `HMRClient` (from
 * `metro-runtime`) as the transport and React Refresh's runtime deciding
 * which updates it can apply. When the runtime asks for a full refresh, or
 * the server reports that the bundle's graph is gone, the app reloads the
 * bundle, as React Native does.
 *
 * `observe()` renders the app: it calls the entry point's exports and,
 * through the `__fuzz` global that generated modules use, every dependency
 * they reach, resolving components to their latest version as React does.
 */
export default class HmrApp {
  readonly #port: number;
  readonly #bundlePath: string;
  readonly #globalPrefix: string;
  readonly #withHmr: boolean;
  #realm: ?Realm = null;
  #client: ?HmrConnection = null;
  #entryId: ?number = null;
  // Each time the bundle is (re)loaded, a new realm.
  #generation: number = 0;
  #timeouts: Set<Timeout> = new Set();
  #intervals: Set<Interval> = new Set();
  // Resolves when the current realm closes.
  #realmClosed: Promise<void> = Promise.resolve();
  #closeRealm: () => void = () => {};
  #loading: ?Promise<void> = null;
  #lastUpdateStartAt: number = 0;
  #lastUpdateDoneAt: number = 0;
  readonly log: Array<string> = [];
  reloads: number = 0;
  loadError: ?string = null;

  constructor(
    port: number,
    bundlePath: string,
    globalPrefix: string,
    withHmr: boolean,
  ) {
    this.#port = port;
    this.#bundlePath = bundlePath;
    this.#globalPrefix = globalPrefix;
    this.#withHmr = withHmr;
  }

  /** Loads the bundle, and connects to `/hot` if this app uses HMR. */
  load(): Promise<void> {
    if (this.#loading == null) {
      this.#loading = this.#load().finally(() => {
        this.#loading = null;
      });
    }
    return this.#loading;
  }

  async #load(): Promise<void> {
    this.close();
    const generation = this.#generation;
    this.#realmClosed = new Promise(resolve => {
      this.#closeRealm = resolve;
    });
    this.loadError = null;
    const response = await request({
      port: this.#port,
      path: this.#bundlePath,
      timeoutMs: 60_000,
    });
    if (generation !== this.#generation) {
      // Closed while the bundle was loading.
      return;
    }
    if (response.kind !== 'response' || response.status !== 200) {
      this.loadError = `the bundle didn't load (${
        response.kind === 'response' ? response.status : response.kind
      })`;
      return;
    }
    const code = response.body.toString();
    const entry = [
      ...code.matchAll(
        new RegExp(`${escape(this.#globalPrefix)}__r\\((\\d+)\\)`, 'g'),
      ),
    ].pop();
    this.#entryId = entry == null ? null : Number(entry[1]);

    const realm = this.#createRealm(generation);
    this.#realm = realm;
    try {
      vm.runInContext(code, realm.context, {
        filename: this.#url(this.#bundlePath),
        timeout: EVALUATION_TIMEOUT_MS,
      });
    } catch (error: unknown) {
      this.loadError = `the bundle threw: ${describeError(error)}`;
    }
    if (this.#withHmr) {
      this.#connect(realm, generation);
    }
  }

  #createRealm(generation: number): Realm {
    const app = this;
    const isCurrent = () => app.#generation === generation;
    const global: {[name: string]: unknown} = {};
    const context = vm.createContext(global);
    const ops: RealmOps = vm.runInContext(REALM_OPS, context);
    // Calls into the app's code, which mustn't be able to hang the fuzzer.
    const call = (fn: unknown, args: ReadonlyArray<unknown>): unknown => {
      global.__fuzzCall = [fn, args];
      const result: unknown = vm.runInContext(
        '__fuzzCall[0](...__fuzzCall[1])',
        context,
        {timeout: EVALUATION_TIMEOUT_MS},
      );
      return result;
    };
    // Errors in the app's code are the app's: React Native shows them in a
    // redbox and carries on.
    const run = (fn: unknown, args: ReadonlyArray<unknown>): void => {
      if (!isCurrent()) {
        return;
      }
      try {
        call(fn, args);
      } catch (error: unknown) {
        app.#note('uncaught error', [describeError(error)]);
      }
    };
    const globals: {[name: string]: unknown} = {
      console: {
        log: (...args: ReadonlyArray<unknown>) =>
          app.#note('console.log', args),
        info: (...args: ReadonlyArray<unknown>) =>
          app.#note('console.info', args),
        warn: (...args: ReadonlyArray<unknown>) =>
          app.#note('console.warn', args),
        error: (...args: ReadonlyArray<unknown>) =>
          app.#note('console.error', args),
        debug: () => {},
        trace: () => {},
        group: () => {},
        groupEnd: () => {},
      },
      // Timers die with the app: `close` clears them.
      setTimeout: (
        fn: unknown,
        ms: number,
        ...args: ReadonlyArray<unknown>
      ) => {
        const timeout: Timeout = setTimeout(() => {
          app.#timeouts.delete(timeout);
          run(fn, args);
        }, ms);
        app.#timeouts.add(timeout);
        return timeout;
      },
      clearTimeout: (timeout: Timeout) => {
        app.#timeouts.delete(timeout);
        clearTimeout(timeout);
      },
      setInterval: (
        fn: unknown,
        ms: number,
        ...args: ReadonlyArray<unknown>
      ) => {
        const interval = setInterval(() => run(fn, args), ms);
        app.#intervals.add(interval);
        return interval;
      },
      clearInterval: (interval: Interval) => {
        app.#intervals.delete(interval);
        clearInterval(interval);
      },
      queueMicrotask: (fn: unknown) => queueMicrotask(() => run(fn, [])),
      WebSocket: ops.guardEvents(WebSocket, (error: unknown) =>
        app.#note('uncaught error', [describeError(error)]),
      ),
      URL,
      process: {env: {NODE_ENV: 'development'}},
      globalEvalWithSourceUrl(code: string, sourceUrl: string): void {
        if (isCurrent()) {
          try {
            vm.runInContext(code, context, {
              filename: sourceUrl,
              timeout: EVALUATION_TIMEOUT_MS,
            });
          } catch (error: unknown) {
            app.#note('uncaught error', [describeError(error)]);
          }
        }
      },
      // Called by `import()` in a lazy bundle, with the split bundle's URL.
      async __loadBundleAsync(bundlePath: string): Promise<void> {
        // As a client's networking does, resolve and encode the URL.
        const url = new URL(bundlePath, app.#url('/'));
        const response = await request({
          port: app.#port,
          path: url.pathname + url.search,
          timeoutMs: 60_000,
        });
        if (response.kind !== 'response' || response.status !== 200) {
          throw new Error(`failed to load ${bundlePath}`);
        }
        if (isCurrent()) {
          vm.runInContext(response.body.toString(), context, {
            filename: app.#url(bundlePath),
            timeout: EVALUATION_TIMEOUT_MS,
          });
          app.#client?.send(
            JSON.stringify({
              type: 'register-entrypoints',
              entryPoints: [app.#url(bundlePath)],
            }),
          );
        }
      },
    };
    for (const name of Object.keys(globals)) {
      global[name] = globals[name];
    }
    global.globalThis = global;
    // React Native's name for the global object, which `HMRClient` uses.
    global.global = global;

    const refresh = evaluateCommonJS(REACT_REFRESH_RUNTIME, context);
    ops.assign(refresh, {
      performFullRefresh(reason: string): void {
        if (isCurrent()) {
          app.#note('full refresh', [reason]);
          app.reloads++;
          void app.load();
        }
      },
    });
    global[`${this.#globalPrefix}__ReactRefresh`] = refresh;
    const renderer = createRenderer(ops, call, refresh);
    global.__fuzz = renderer;
    return {global, context, ops, call, renderer};
  }

  #connect(realm: Realm, generation: number): void {
    const isCurrent = () => this.#generation === generation;
    const client = realm.ops.connect(
      evaluateCommonJS(HMR_CLIENT, realm.context),
      `ws://127.0.0.1:${this.#port}/hot`,
      {
        updateStart: () => {
          this.#lastUpdateStartAt = Date.now();
        },
        updateDone: () => {
          this.#lastUpdateDoneAt = Date.now();
        },
        error: (type: unknown, message: unknown) => {
          this.#note('hmr error', [type, message]);
          // As React Native does: the graph is gone, so only a reload can
          // help.
          if (
            isCurrent() &&
            (type === 'GraphNotFoundError' || type === 'RevisionNotFoundError')
          ) {
            this.reloads++;
            void this.load();
          }
        },
        close: () => this.#note('hmr closed', []),
      },
    );
    this.#client = client;
    client.send(
      JSON.stringify({
        type: 'register-entrypoints',
        entryPoints: [this.#url(this.#bundlePath)],
      }),
    );
    client.send(JSON.stringify({type: 'log-opt-in'}));
    client.enable();
  }

  /**
   * Waits until the app has applied every update the server started after
   * `since`, or `timeoutMs` passes. Returns whether it did.
   */
  async waitForUpdates(since: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.#loading;
      if (
        this.#lastUpdateStartAt > since &&
        this.#lastUpdateDoneAt >= this.#lastUpdateStartAt
      ) {
        // React Refresh applies updates after a 30ms debounce.
        await delay(100);
        if (this.#loading == null) {
          return true;
        }
      }
      await delay(20);
    }
    return false;
  }

  /** Renders the app; see the class comment. */
  async observe(): Promise<string> {
    await this.#loading;
    const realm = this.#realm;
    const realmClosed = this.#realmClosed;
    const entryId = this.#entryId;
    if (this.loadError != null || realm == null || entryId == null) {
      return `<not loaded: ${this.loadError ?? 'no entry point'}>`;
    }
    const metroRequire = realm.global[`${this.#globalPrefix}__r`];
    if (typeof metroRequire !== 'function') {
      return '<no module system>';
    }
    let exports;
    try {
      exports = realm.call(metroRequire, [entryId]);
    } catch (error: unknown) {
      return `<the entry point throws: ${describeError(error)}>`;
    }
    const rendered = await Promise.race([
      realm.renderer.render(exports),
      // The app's promises stop settling once its realm closes.
      realmClosed.then(() => RELOADED),
    ]);
    if (rendered === RELOADED) {
      return '<reloaded while rendering>';
    }
    return JSON.stringify(rendered) ?? '<undefined>';
  }

  close(): void {
    this.#generation++;
    this.#closeRealm();
    for (const timeout of this.#timeouts) {
      clearTimeout(timeout);
    }
    this.#timeouts.clear();
    for (const interval of this.#intervals) {
      clearInterval(interval);
    }
    this.#intervals.clear();
    this.#client?.close();
    this.#client = null;
    this.#realm = null;
  }

  #url(urlPath: string): string {
    return `http://127.0.0.1:${this.#port}${urlPath}`;
  }

  #note(kind: string, args: ReadonlyArray<unknown>): void {
    if (this.log.length < 200) {
      this.log.push(
        `${kind}: ${args
          .map(arg => String(arg))
          .join(' ')
          .slice(0, 500)}`,
      );
    }
  }
}

type Realm = Readonly<{
  global: {[name: string]: unknown},
  context: vm$Context,
  ops: RealmOps,
  // Calls a function of the app's, with a timeout.
  call: (fn: unknown, args: ReadonlyArray<unknown>) => unknown,
  renderer: Renderer,
}>;

type HmrConnection = {
  send(message: string): void,
  enable(): void,
  close(): void,
};

/**
 * The few operations on the app's own values, which have no static types.
 * They run in the app's realm (`REALM_OPS`).
 */
type RealmOps = Readonly<{
  call: (fn: unknown, args: ReadonlyArray<unknown>) => unknown,
  callMethod: (
    value: unknown,
    name: string,
    args: ReadonlyArray<unknown>,
  ) => unknown,
  get: (value: unknown, key: string) => unknown,
  keys: (value: unknown) => Array<string>,
  toArray: (value: unknown) => Array<unknown>,
  isThenable: (value: unknown) => boolean,
  then: (
    value: unknown,
    onFulfilled: (result: unknown) => unknown,
    onRejected: (error: unknown) => unknown,
  ) => Promise<unknown>,
  assign: (target: unknown, source: {...}) => void,
  // `WebSocket`, with an error thrown by an event handler reported instead
  // of reaching the process.
  guardEvents: (
    WebSocketClass: Class<WebSocket>,
    onError: (error: unknown) => void,
  ) => Class<WebSocket>,
  // Starts `metro-runtime`'s `HMRClient`, given its module's exports.
  connect: (
    HMRClientModule: unknown,
    url: string,
    on: Readonly<{
      updateStart: () => void,
      updateDone: () => void,
      error: (type: unknown, message: unknown) => void,
      close: () => void,
    }>,
  ) => HmrConnection,
}>;

const REALM_OPS = `({
  call: (fn, args) => fn(...args),
  callMethod: (value, name, args) => value[name](...args),
  get: (value, key) => value[key],
  keys: value => Object.keys(value),
  toArray: value => Array.from(value),
  isThenable: value => typeof value?.then === 'function',
  then: (value, onFulfilled, onRejected) =>
    Promise.resolve(value).then(onFulfilled, onRejected),
  assign: (target, source) => Object.assign(target, source),
  guardEvents: (WebSocketClass, onError) => {
    class GuardedWebSocket extends WebSocketClass {}
    for (const name of ['onopen', 'onmessage', 'onclose', 'onerror']) {
      const {get, set} = Object.getOwnPropertyDescriptor(WebSocketClass.prototype, name);
      Object.defineProperty(GuardedWebSocket.prototype, name, {
        configurable: true,
        get() {
          return get.call(this);
        },
        set(handler) {
          set.call(this, typeof handler !== 'function' ? handler : event => {
            try {
              handler(event);
            } catch (error) {
              onError(error);
            }
          });
        },
      });
    }
    return GuardedWebSocket;
  },
  connect: (HMRClientModule, url, on) => {
    const HMRClient = HMRClientModule.default ?? HMRClientModule;
    const client = new HMRClient(url);
    client.on('update-start', on.updateStart);
    client.on('update-done', on.updateDone);
    client.on('error', error => on.error(error?.type, error?.message));
    client.on('close', on.close);
    return {
      send: message => client.send(message),
      enable: () => client.enable(),
      close: () => client.close(),
    };
  },
})`;

type Renderer = Readonly<{
  r: (value: unknown) => unknown,
  weak: (id: unknown) => string,
  render: (value: unknown) => Promise<unknown>,
}>;

/**
 * The `__fuzz` global generated modules use: `r()` renders a dependency when
 * a module is rendered, and `weak()` hides module ids, which are opaque.
 */
function createRenderer(
  ops: RealmOps,
  call: (fn: unknown, args: ReadonlyArray<unknown>) => unknown,
  refresh: unknown,
): Renderer {
  const MAX_DEPTH = 24;
  const MAX_VALUES = 10_000;
  let depth = 0;
  // Per render: values already rendered, which are rendered once, and how
  // many values have been rendered.
  let rendered = new Set<unknown>();
  let count = 0;
  const render = (value: unknown): unknown => {
    if (depth > MAX_DEPTH) {
      return '<too deep>';
    }
    if (++count > MAX_VALUES) {
      return '<too big>';
    }
    depth++;
    try {
      if (
        value == null ||
        (typeof value !== 'object' && typeof value !== 'function')
      ) {
        return typeof value === 'undefined' ? '<undefined>' : value;
      }
      if (rendered.has(value)) {
        return '<rendered above>';
      }
      rendered.add(value);
      if (ops.isThenable(value)) {
        return ops.then(
          value,
          render,
          error => `<rejects: ${describeError(error)}>`,
        );
      }
      if (typeof value === 'function') {
        if (typeof ops.get(value, 'keys') === 'function') {
          // A `require.context` module.
          return Object.fromEntries(
            ops
              .toArray(ops.callMethod(value, 'keys', []))
              .map(key => String(key))
              .sort()
              .map(key => [key, render(call(value, [key]))]),
          );
        }
        // As React does, render the latest version of a component.
        const family = ops.callMethod(refresh, 'getFamilyByType', [value]);
        const latest = family != null ? ops.get(family, 'current') : value;
        try {
          return render(call(latest, []));
        } catch (error: unknown) {
          return `<throws: ${describeError(error)}>`;
        }
      }
      if (Array.isArray(value)) {
        return value.map(render);
      }
      const result: {[key: string]: unknown} = {};
      for (const key of ops.keys(value).sort()) {
        if (key !== '__esModule') {
          try {
            result[key] = render(ops.get(value, key));
          } catch (error: unknown) {
            result[key] = `<throws: ${describeError(error)}>`;
          }
        }
      }
      return result;
    } finally {
      depth--;
    }
  };
  const resolveDeep = async (value: unknown): Promise<unknown> => {
    const resolved = await value;
    if (Array.isArray(resolved)) {
      return Promise.all(resolved.map(resolveDeep));
    }
    if (resolved != null && typeof resolved === 'object') {
      const result: {[key: string]: unknown} = {};
      for (const key of ops.keys(resolved)) {
        result[key] = await resolveDeep(ops.get(resolved, key));
      }
      return result;
    }
    return resolved;
  };
  return {
    r: render,
    weak: (id: unknown) => `<weak ${typeof id}>`,
    render: (value: unknown) => {
      rendered = new Set();
      count = 0;
      return resolveDeep(render(value));
    },
  };
}

// How long the app's code may run at a time.
const RELOADED: symbol = Symbol('reloaded');

type Timeout = ReturnType<typeof setTimeout>;
type Interval = ReturnType<typeof setInterval>;

const EVALUATION_TIMEOUT_MS = 10_000;

function describeError(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Modules evaluated in each app's realm, compiled once.
const metroRuntimeRoot = path.dirname(
  require.resolve('metro-runtime/package.json'),
);
const HMR_CLIENT = {
  main: path.join(metroRuntimeRoot, 'src/modules/HMRClient.js'),
  modules: {
    './vendor/eventemitter3': path.join(
      metroRuntimeRoot,
      'src/modules/vendor/eventemitter3.js',
    ),
  },
};
const REACT_REFRESH_RUNTIME = {
  main: path.join(
    path.dirname(require.resolve('react-refresh/runtime')),
    'cjs/react-refresh-runtime.development.js',
  ),
  modules: {},
};

const compiled = new Map<string, string>();

function compile(filePath: string): string {
  let code = compiled.get(filePath);
  if (code == null) {
    code =
      transformSync(fs.readFileSync(filePath, 'utf8'), {
        filename: filePath,
        babelrc: false,
        configFile: false,
        plugins: [
          require.resolve('flow-parser/babel-plugin'),
          require.resolve('@babel/plugin-transform-flow-strip-types'),
          require.resolve('@babel/plugin-transform-modules-commonjs'),
        ],
      })?.code ?? '';
    compiled.set(filePath, code);
  }
  return code;
}

/** Evaluates a CommonJS module in a realm and returns its exports. */
function evaluateCommonJS(
  spec: Readonly<{main: string, modules: Readonly<{[name: string]: string}>}>,
  context: vm$Context,
): unknown {
  const load = (filePath: string): unknown => {
    const module: {exports: unknown} = {exports: {}};
    const factory: (
      module: {exports: unknown},
      exports: unknown,
      require: (name: string) => unknown,
      process: {...},
    ) => void = vm.runInContext(
      `(function (module, exports, require, process) {${compile(filePath)}\n})`,
      context,
      {filename: filePath},
    );
    factory(
      module,
      module.exports,
      (name: string) => {
        const dependency = spec.modules[name];
        if (dependency == null) {
          throw new Error(`Cannot find module ${name}`);
        }
        return load(dependency);
      },
      {env: {NODE_ENV: 'development'}},
    );
    return module.exports;
  };
  return load(spec.main);
}
