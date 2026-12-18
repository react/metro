/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import type {CrawlWatcher} from './crawlers/node';
import type {
  Console,
  Crawler,
  CrawlerOptions,
  CrawlResult,
  MaybeCodedError,
  Path,
  PerfLogger,
  WatcherBackend,
  WatcherBackendChangeEvent,
  WatchmanClocks,
  WatchmanClockSpec,
} from './flow-types';
import type {WatcherOptions as WatcherBackendOptions} from './watchers/common';

import nodeCrawl from './crawlers/node';
import watchmanCrawl from './crawlers/watchman';
import getResourceLimitAdvice from './lib/getResourceLimitAdvice';
import normalizePathSeparatorsToPosix from './lib/normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from './lib/normalizePathSeparatorsToSystem';
import relativePathWithin from './lib/relativePathWithin';
import {RootPathUtils} from './lib/RootPathUtils';
import {LOST_EVENT, TOUCH_EVENT} from './watchers/common';
import FallbackWatcher from './watchers/FallbackWatcher';
import NativeWatcher from './watchers/NativeWatcher';
import WatchmanWatcher from './watchers/WatchmanWatcher';
import debugModule from 'debug';
import EventEmitter from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';
import nullthrows from 'nullthrows';

const debug = debugModule('Metro:Watcher');

const MAX_WAIT_TIME = 240000;

// For a backend that isn't live as soon as it starts, how long to wait for each
// health check that confirms a watch, and for the watch overall.
const LIVE_CHECK_TIMEOUT = 200;
const MAX_LIVE_WAIT_TIME = 10000;

type InternalCrawlOptions = Readonly<{
  // For a node crawl to report what it lists to, one for each root.
  crawlWatchers?: ?ReadonlyArray<?CrawlWatcher>,
  previousState: CrawlerOptions['previousState'],
  roots: ReadonlyArray<string>,
  subpath?: string,
  useWatchman: boolean,
}>;

export type WatcherOptions = {
  abortSignal: AbortSignal,
  // Basenames of regular files to include regardless of extension.
  additionalBasenames: ReadonlyArray<string>,
  additionalFiles: ReadonlyArray<string>,
  computeSha1: boolean,
  console: Console,
  /**
   * Replaces the built-in Watchman/node crawlers for all crawling, including
   * the scoped re-crawl issued on a directory-rename event in watch mode -
   * which passes `subpath` and narrowed `roots` that the crawler is expected to
   * honour, exactly as the built-ins do.
   *
   * Watching itself is unaffected: change events still come from the built-in
   * watcher backends.
   */
  crawl?: ?Crawler,
  enableSymlinks: boolean,
  extensions: ReadonlyArray<string>,
  healthCheckFilePrefix: string,
  ignoreForCrawl: (filePath: string) => boolean,
  ignorePatternForWatch: RegExp,
  perfLogger: ?PerfLogger,
  roots: ReadonlyArray<string>,
  rootDir: string,
  useWatchman: boolean,
  watch: boolean,
  watchmanDeferStates: ReadonlyArray<string>,
};

let nextInstanceId = 0;

/**
 * A root could not be watched, or crawled again. Changes under it may be missed
 * from then on.
 */
export class WatchError extends Error {
  readonly code: ?string;
  readonly root: string;

  constructor(root: string, cause: Error) {
    super(
      `metro-file-map: Failed to track changes under ${root}, so some may be ` +
        `missed: ${cause.message.trim()}${getResourceLimitAdvice(cause) ?? ''}`,
      {cause},
    );
    this.name = 'WatchError';
    const codedError: MaybeCodedError = cause;
    // The node crawler wraps an error caused by a resource limit. The cast is
    // because an error's `cause` could be anything.
    const wrappedError: ?MaybeCodedError = cause.cause as $FlowFixMe;
    this.code = codedError.code ?? wrappedError?.code;
    this.root = root;
  }
}

export type HealthCheckResult =
  | {type: 'error', timeout: number, error: Error, watcher: ?string}
  | {type: 'success', timeout: number, timeElapsed: number, watcher: ?string}
  | {type: 'timeout', timeout: number, watcher: ?string, pauseReason: ?string};

export class Watcher extends EventEmitter {
  #activeWatcher: ?string;
  #backends: Array<WatcherBackend> = [];
  // Events received by started backends before watch() is called, to be
  // replayed once it is.
  #bufferedEvents: Array<WatcherBackendChangeEvent> = [];
  #closed: boolean = false;
  #createBackend: ?(root: Path) => Promise<WatcherBackend>;
  // Whether a started backend's watches need confirming before they are
  // relied on.
  #confirmWatches: boolean = false;
  readonly #instanceId: number;
  // Backends that lost their root, until they are restarted, or that failed.
  readonly #inactiveBackends: WeakSet<WatcherBackend> = new WeakSet();
  #nextHealthCheckId: number = 0;
  #onChange: ?(change: WatcherBackendChangeEvent) => void;
  readonly #options: WatcherOptions;
  readonly #pathUtils: RootPathUtils;
  #prepared: ?Promise<?ReadonlyArray<?CrawlWatcher>>;
  // By absolute root, backends that lost it and will watch it again if it
  // returns.
  readonly #restartableBackends: Map<Path, WatcherBackend> = new Map();
  readonly #startingBackends: Set<WatcherBackend> = new Set();
  readonly #pendingHealthChecks: Map<
    /* basename */ string,
    /* resolve */ () => void,
  > = new Map();
  // Whether watch() uses a Watchman backend. False if the Watchman crawl fell
  // back to the node crawler, which returns no clock to subscribe `since`.
  #useWatchmanWatcher: boolean;

  constructor(options: WatcherOptions) {
    super();
    this.#options = options;
    this.#pathUtils = new RootPathUtils(options.rootDir);
    this.#instanceId = nextInstanceId++;
    this.#useWatchmanWatcher = options.useWatchman;
  }

  /**
   * Start anything that must be running before the crawl begins, which in
   * watch mode without Watchman is the backends, with their watches
   * confirmed. crawl() waits for this, and calling it earlier lets other work,
   * such as reading a cache, overlap with it. Resolves to the node crawl's
   * watchers, if any.
   */
  prepareCrawl(): Promise<?ReadonlyArray<?CrawlWatcher>> {
    this.#prepared ??= this.#prepareCrawl();
    return this.#prepared;
  }

  async #prepareCrawl(): Promise<?ReadonlyArray<?CrawlWatcher>> {
    this.#options.perfLogger?.point('prepareCrawl_start');
    const options = this.#options;

    // Non-Watchman backends have no clock to subscribe `since`, so they must
    // already be watching before the crawl begins, and their events buffered,
    // for changes made while crawling not to be missed. Watchman backends are
    // started by watch(), which subscribes `since` the crawl's clock to cover
    // the same window. If the Watchman crawl falls back to the node crawler,
    // there is no clock, so #crawl() starts non-Watchman backends before the
    // node crawl instead.
    //
    // The node crawler lists every directory under the roots, so a
    // FallbackWatcher started for it can watch each just before it is listed,
    // instead of walking the roots again.
    let crawlWatchers: ?ReadonlyArray<?CrawlWatcher> = null;
    if (!options.useWatchman) {
      const crawlFed =
        options.crawl == null && this.#getBackendClass() === FallbackWatcher;
      await this.#startBackendsBeforeCrawl({crawlFed});
      if (crawlFed) {
        // By root, since a root lost while starting has no backend.
        crawlWatchers = this.#options.roots.map(root => {
          const absoluteRoot = path.resolve(root);
          const backend = this.#backends.find(b => b.root === absoluteRoot);
          return backend instanceof FallbackWatcher
            ? backend.getCrawlWatcher()
            : null;
        });
      }
    }
    this.#options.perfLogger?.point('prepareCrawl_end');
    return crawlWatchers;
  }

  async crawl(
    previousState: CrawlerOptions['previousState'],
  ): Promise<CrawlResult> {
    this.#options.perfLogger?.point('crawl_start');
    const options = this.#options;
    const crawlWatchers = await this.prepareCrawl();

    const result = await this.#crawl({
      crawlWatchers,
      previousState,
      roots: options.roots,
      useWatchman: options.useWatchman,
    });

    this.#options.perfLogger?.point('crawl_end');
    return result;
  }

  async #startBackendsBeforeCrawl({
    crawlFed = false,
  }: {crawlFed?: boolean} = {}): Promise<void> {
    if (!this.#options.watch) {
      return;
    }
    await this.#startBackends(null, {crawlFed});
  }

  async recrawl(
    subpath: string,
    currentFileSystem: CrawlerOptions['previousState']['fileSystem'],
  ): Promise<CrawlResult> {
    return this.#crawl({
      previousState: {
        clocks: new Map(),
        fileSystem: currentFileSystem,
      },
      roots: [this.#pathUtils.normalToAbsolute(subpath)],
      subpath,
      // The crawler that matches the watcher backends, so that files have the
      // same ignores and metadata as the rest of the map.
      useWatchman: this.#useWatchmanWatcher,
    });
  }

  async #crawl(crawlOptions: InternalCrawlOptions): Promise<CrawlResult> {
    const options = this.#options;
    const {crawlWatchers, useWatchman, subpath} = crawlOptions;

    const ignoreForCrawl = (filePath: string) =>
      options.ignoreForCrawl(filePath) ||
      path.basename(filePath).startsWith(this.#options.healthCheckFilePrefix);
    // A supplied crawler is, by construction, not `watchmanCrawl`, so it takes
    // the unwrapped branch below: no node-crawler fallback, failures propagate.
    const crawl = options.crawl ?? (useWatchman ? watchmanCrawl : nodeCrawl);
    let crawler = crawl === watchmanCrawl ? 'watchman' : 'node';
    if (options.crawl != null) {
      crawler = 'custom';
    }

    options.abortSignal.throwIfAborted();

    const crawlerOptions: CrawlerOptions = {
      abortSignal: options.abortSignal,
      additionalBasenames: options.additionalBasenames,
      additionalFiles: options.additionalFiles,
      computeSha1: options.computeSha1,
      console: options.console,
      includeSymlinks: options.enableSymlinks,
      extensions: options.extensions,
      ignore: ignoreForCrawl,
      onStatus: status => {
        this.emit('status', status);
      },
      perfLogger: options.perfLogger,
      previousState: crawlOptions.previousState,
      rootDir: options.rootDir,
      roots: crawlOptions.roots,
      subpath,
    };

    debug('Crawling roots: %s with %s crawler.', crawlOptions.roots, crawler);

    let delta: CrawlResult;
    try {
      // Crawl watchers are only given for the node crawler.
      delta =
        crawlWatchers != null
          ? await nodeCrawl(crawlerOptions, crawlWatchers)
          : await crawl(crawlerOptions);
    } catch (firstError) {
      // A recrawl in watch mode doesn't fall back, since Watchman backends are
      // already watching.
      if (crawl !== watchmanCrawl || (subpath != null && options.watch)) {
        throw firstError;
      }
      crawler = 'node';
      options.console.warn(
        'metro-file-map: Watchman crawl failed. Retrying once with node ' +
          'crawler.' +
          (getResourceLimitAdvice(firstError) ??
            "\n  Usually this happens when watchman isn't running. Create " +
              "an empty `.watchmanconfig` file in your project's root folder " +
              'or initialize a git or hg repository in your project.') +
          '\n  ' +
          firstError.toString(),
      );
      // Watch with a non-Watchman backend, started before the node crawl so
      // that changes made during it are not missed.
      this.#useWatchmanWatcher = false;
      await this.#startBackendsBeforeCrawl();
      try {
        delta = await nodeCrawl(crawlerOptions);
      } catch (retryError) {
        throw new Error(
          'Crawler retry failed:\n' +
            `  Original error: ${firstError.message}\n` +
            `  Retry error: ${retryError.message}\n`,
        );
      }
    }

    debug(
      'Crawler "%s" returned %d added/modified, %d removed, %d clock(s).',
      crawler,
      delta.changedFiles.size,
      delta.removedFiles.size,
      delta.clocks?.size ?? 0,
    );
    return delta;
  }

  async watch(
    onChange: (change: WatcherBackendChangeEvent) => void,
    clocks?: WatchmanClocks,
  ): Promise<void> {
    this.#onChange = onChange;

    // Replay anything a backend started before the crawl reported in the
    // meantime - these are handled exactly like live events.
    const bufferedEvents = this.#bufferedEvents;
    this.#bufferedEvents = [];
    for (const event of bufferedEvents) {
      onChange(event);
    }

    if (this.#createBackend == null) {
      await this.#startBackends(clocks);
    }
  }

  #getBackendClass():
    Class<WatchmanWatcher> | Class<NativeWatcher> | Class<FallbackWatcher> {
    // WatchmanWatcher > NativeWatcher > FallbackWatcher
    return this.#useWatchmanWatcher
      ? WatchmanWatcher
      : NativeWatcher.isSupported()
        ? NativeWatcher
        : FallbackWatcher;
  }

  async #startBackends(
    clocks: ?WatchmanClocks,
    {crawlFed = false}: {crawlFed?: boolean} = {},
  ): Promise<void> {
    const {additionalFiles, extensions, ignorePatternForWatch} = this.#options;
    const useWatchman = this.#useWatchmanWatcher;
    const WatcherImpl = this.#getBackendClass();

    let watcher = 'fallback';
    if (WatcherImpl === WatchmanWatcher) {
      watcher = 'watchman';
    } else if (WatcherImpl === NativeWatcher) {
      watcher = 'native';
    }
    debug(`Using watcher: ${watcher}`);
    this.#options.perfLogger?.annotate({string: {watcher}});
    this.#activeWatcher = watcher;

    // Crawl clocks are keyed by path relative to the project root, but a
    // backend only learns its Watchman watch root after `watch-project`, so
    // hand each the whole map keyed by absolute watch root to look up.
    let watchmanClocks: ?Map<string, WatchmanClockSpec>;
    if (useWatchman && clocks != null) {
      watchmanClocks = new Map(
        [...clocks].map(([root, clockSpec]) => [
          normalizePathSeparatorsToPosix(
            this.#pathUtils.normalToAbsolute(
              normalizePathSeparatorsToSystem(root),
            ),
          ),
          clockSpec,
        ]),
      );
    }

    const createWatcherBackend = async (
      root: Path,
      rootClocks: ?Map<string, WatchmanClockSpec>,
      {crawlFed = false}: {crawlFed?: boolean} = {},
    ): Promise<WatcherBackend> => {
      const watcherOptions: WatcherBackendOptions = {
        crawlFed,
        included: {
          extensions: new Set(extensions),
          basenames: new Set(this.#options.additionalBasenames),
          // Ensure we always watch any health check files
          basenamePrefixes: [this.#options.healthCheckFilePrefix],
          paths: new Set(
            additionalFiles.flatMap(
              filePath => relativePathWithin(root, filePath) ?? [],
            ),
          ),
        },
        ignored: ignorePatternForWatch,
        watchmanDeferStates: this.#options.watchmanDeferStates,
        clocks: rootClocks,
      };
      const watcher: WatcherBackend = new WatcherImpl(root, watcherOptions);

      watcher.onError(error => {
        this.#onBackendError(watcher, error);
      });
      watcher.onFileEvent(change => {
        if (change.event === LOST_EVENT) {
          debug('Lost the watch of %s', root);
          if (WatcherImpl.isRestartable()) {
            this.#deactivateBackend(watcher);
            this.#restartableBackends.set(watcher.root, watcher);
          } else {
            this.#stopBackend(watcher);
          }
        }
        const basename = path.basename(change.relativePath);
        if (basename.startsWith(this.#options.healthCheckFilePrefix)) {
          if (change.event === TOUCH_EVENT) {
            debug(
              'Observed possible health check cookie: %s in %s',
              change.relativePath,
              root,
            );
            this.#handleHealthCheckObservation(basename);
          }
          return;
        }
        const onChange = this.#onChange;
        if (onChange != null) {
          onChange(change);
        } else {
          this.#bufferedEvents.push(change);
        }
      });

      await this.#startBackend(watcher);
      return watcher;
    };

    // A root added by watchRoot() is watched before it is crawled, so it
    // needs no crawl clock.
    this.#createBackend = root => createWatcherBackend(root, null);
    const starting = this.#options.roots.map(root =>
      createWatcherBackend(root, watchmanClocks, {crawlFed}),
    );
    let backends;
    try {
      backends = await Promise.all(starting);
    } catch (error) {
      // Stop the other roots as they start, since `close()` can't reach them.
      for (const backend of starting) {
        void backend.then(
          started => started.stopWatching(),
          () => {},
        );
      }
      throw error;
    }
    this.#backends = backends.filter(
      backend => !this.#inactiveBackends.has(backend),
    );
    // end() may have closed us before the backends were set - don't leak them.
    if (this.#options.abortSignal.aborted) {
      await this.close();
      return;
    }
    // Confirmed only once every backend has started, because starting one may
    // restart the others' watches (NativeWatchers share one FSEvents stream).
    this.#confirmWatches = !WatcherImpl.isLiveOnStart();
    if (this.#confirmWatches) {
      await Promise.all(
        this.#options.roots.map((root, i) =>
          this.#waitUntilLive(root, backends[i]),
        ),
      );
    }
  }

  async #startBackend(backend: WatcherBackend): Promise<void> {
    let rejectTimeout: ?ReturnType<typeof setTimeout>;
    this.#startingBackends.add(backend);
    try {
      await Promise.race([
        backend.startWatching(),
        new Promise<void>((resolve, reject) => {
          rejectTimeout = setTimeout(
            () => reject(new Error('Failed to start watch mode.')),
            MAX_WAIT_TIME,
          );
        }),
      ]);
    } catch (error) {
      // Release whatever the backend acquired before failing, e.g. a
      // Watchman connection, which would otherwise hold the process open.
      await backend.stopWatching();
      throw getResourceLimitAdvice(error) != null
        ? new WatchError(backend.root, error)
        : error;
    } finally {
      this.#startingBackends.delete(backend);
      if (rejectTimeout != null) {
        clearTimeout(rejectTimeout);
      }
    }
  }

  /**
   * Check the health of a root's watch until it reports a change, so that
   * changes made from now on aren't missed. Warns if it can't be confirmed.
   */
  async #waitUntilLive(root: Path, backend: WatcherBackend): Promise<void> {
    const isAbandoned = () =>
      this.#closed ||
      this.#options.abortSignal.aborted ||
      this.#inactiveBackends.has(backend);
    const deadline = Date.now() + MAX_LIVE_WAIT_TIME;
    let result;
    do {
      if (isAbandoned()) {
        return;
      }
      result = await this.#checkHealth(root, LIVE_CHECK_TIMEOUT);
    } while (result.type === 'timeout' && Date.now() < deadline);
    debug('Confirming the watch of %s: %s', root, result.type);
    if (result.type !== 'success' && !isAbandoned()) {
      this.#options.console.warn(
        `metro-file-map: Could not confirm that ${root} is being watched ` +
          `(${result.type}). Changes made during startup may be missed.`,
      );
    }
  }

  /**
   * Watch a root in addition to those given at construction, reporting its
   * changes to the `onChange` passed to `watch()`. Does nothing for a root
   * already watched, or outside watch mode, i.e. before the backends for the
   * initial roots have started.
   *
   * A root that is not a directory, or stops being one, is reported to
   * `onChange` as a 'lost' event, after which it is no longer watched.
   */
  async watchRoot(root: Path): Promise<void> {
    const createBackend = this.#createBackend;
    const absoluteRoot = path.resolve(root);
    if (
      createBackend == null ||
      this.#closed ||
      this.#backends.some(b => b.root === absoluteRoot)
    ) {
      return;
    }
    let backend = this.#restartableBackends.get(absoluteRoot);
    if (backend != null) {
      this.#restartableBackends.delete(absoluteRoot);
      this.#inactiveBackends.delete(backend);
      await this.#startBackend(backend);
    } else {
      backend = await createBackend(root);
    }
    // `close()` may have been called while the backend was starting.
    if (this.#closed) {
      await backend.stopWatching();
      return;
    }
    // It may have lost its root or failed while it was starting.
    if (this.#inactiveBackends.has(backend)) {
      return;
    }
    this.#backends.push(backend);
    if (this.#confirmWatches) {
      await this.#waitUntilLive(root, backend);
    }
  }

  /**
   * Stop watching a root, whether given at construction or to `watchRoot()`.
   */
  async unwatchRoot(root: Path): Promise<void> {
    const absoluteRoot = path.resolve(root);
    const stopping = this.#backends.filter(b => b.root === absoluteRoot);
    this.#backends = this.#backends.filter(b => b.root !== absoluteRoot);
    await Promise.all(stopping.map(backend => backend.stopWatching()));
  }

  /**
   * A backend failed in a way it could not recover from: stop it, and report
   * the failure as an 'error' event.
   */
  #onBackendError(backend: WatcherBackend, error: Error): void {
    if (this.#closed) {
      debug('Ignoring an error from a closed watcher: %s', error.message);
      return;
    }
    this.#stopBackend(backend);
    this.emit('error', new WatchError(backend.root, error));
  }

  #deactivateBackend(backend: WatcherBackend): void {
    this.#inactiveBackends.add(backend);
    this.#backends = this.#backends.filter(b => b !== backend);
  }

  #stopBackend(backend: WatcherBackend): void {
    this.#deactivateBackend(backend);
    this.#restartableBackends.delete(backend.root);
    void backend.stopWatching();
  }

  #handleHealthCheckObservation(basename: string) {
    const resolveHealthCheck = this.#pendingHealthChecks.get(basename);
    if (!resolveHealthCheck) {
      return;
    }
    resolveHealthCheck();
  }

  async close() {
    this.#closed = true;
    await Promise.all(
      [
        ...this.#backends,
        ...this.#restartableBackends.values(),
        ...this.#startingBackends,
      ].map(watcher => watcher.stopWatching()),
    );
    this.#activeWatcher = null;
  }

  async checkHealth(timeout: number): Promise<HealthCheckResult> {
    return this.#checkHealth(this.#options.rootDir, timeout);
  }

  /**
   * Write a health check file into `dir`, and wait for a backend to report it.
   */
  async #checkHealth(dir: Path, timeout: number): Promise<HealthCheckResult> {
    const healthCheckId = this.#nextHealthCheckId++;
    if (healthCheckId === Number.MAX_SAFE_INTEGER) {
      this.#nextHealthCheckId = 0;
    }
    const watcher = this.#activeWatcher;
    const basename =
      this.#options.healthCheckFilePrefix +
      '-' +
      process.pid +
      '-' +
      this.#instanceId +
      '-' +
      healthCheckId;
    const healthCheckPath = path.join(dir, basename);
    let result: ?HealthCheckResult;
    const timeoutPromise = new Promise(resolve =>
      setTimeout(resolve, timeout),
    ).then(() => {
      if (!result) {
        result = {
          type: 'timeout',
          pauseReason: this.#backends[0]?.getPauseReason(),
          timeout,
          watcher,
        };
      }
    });
    const startTime = performance.now();
    debug('Creating health check cookie: %s', healthCheckPath);
    const creationPromise = fs.promises
      .writeFile(healthCheckPath, String(startTime))
      .catch(error => {
        if (!result) {
          result = {
            type: 'error',
            error,
            timeout,
            watcher,
          };
        }
      });
    const observationPromise = new Promise(resolve => {
      this.#pendingHealthChecks.set(basename, resolve);
    }).then(() => {
      if (!result) {
        result = {
          type: 'success',
          timeElapsed: performance.now() - startTime,
          timeout,
          watcher,
        };
      }
    });
    await Promise.race([
      timeoutPromise,
      creationPromise.then(() => observationPromise),
    ]);
    this.#pendingHealthChecks.delete(basename);
    // Chain a deletion to the creation promise (which may not have even settled yet!),
    // don't await it, and swallow errors. This is just best-effort cleanup.
    // $FlowFixMe[unused-promise]
    creationPromise.then(() =>
      fs.promises.unlink(healthCheckPath).catch(() => {}),
    );
    debug('Health check result: %o', result);
    return nullthrows(result);
  }
}
