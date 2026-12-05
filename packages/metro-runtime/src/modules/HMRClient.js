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

'use strict';
import type {HmrModule} from './types';
import type {
  HmrMessage,
  HmrModuleUpdateListener,
  HmrModuleUpdateSubscription,
  HmrUpdate,
} from './types';

const EventEmitter = require('./vendor/eventemitter3');

const HEARTBEAT_INTERVAL_MS = 20_000;

type SocketState = 'opening' | 'open' | 'closed';

type ModuleUpdateRegistry = {
  readonly listeners: Set<{readonly listener: HmrModuleUpdateListener}>,
  clients: number,
};

// Read once, because a later bundle in the same realm (e.g. a Module
// Federation remote) reassigns it. Outside a Metro bundle, e.g. in Jest, the
// prelude that declares it does not run.
const GLOBAL_PREFIX: string = global.__METRO_GLOBAL_PREFIX__ ?? '';

// Every copy of this module in a bundle shares one registry, so a listener
// registered through one copy of metro-runtime is notified by a client created
// from another. Each global prefix, i.e. each bundle in the realm, has its own
// registry. The key is versioned because the registry's shape is a contract
// between copies.
const moduleUpdateRegistry: ModuleUpdateRegistry = (() => {
  const key = Symbol.for(
    `metro-runtime/HMRClient/moduleUpdates/v1/${GLOBAL_PREFIX}`,
  );
  if (global[key] == null) {
    global[key] = {listeners: new Set(), clients: 0};
  }
  return global[key];
})();

const inject = (hmrModule: HmrModule) => {
  const {
    module: [id, code],
    sourceURL,
  } = hmrModule;
  Array.from(moduleUpdateRegistry.listeners).forEach(({listener}) => {
    try {
      listener(code, sourceURL);
    } catch (error) {
      console.error(
        `Error while calling a module update listener for module ${id}: `,
        error,
      );
    }
  });
  // Some engines do not support `sourceURL` as a comment. We expose a
  // `globalEvalWithSourceUrl` function to handle updates in that case.
  if (global.globalEvalWithSourceUrl) {
    global.globalEvalWithSourceUrl(code, sourceURL);
  } else {
    // eslint-disable-next-line no-eval
    eval(code);
  }
};

const HMRClientOnUpdate = global.HMRClientOnUpdate as Array<
  (update: HmrModule) => void,
>;

const injectUpdate = (update: HmrUpdate) => {
  HMRClientOnUpdate.forEach(callback => {
    update.added.forEach(callback);
    update.modified.forEach(callback);
  });
};

class HMRClient extends EventEmitter {
  /**
   * Registers a listener for HMR module updates. The client invokes it with
   * the code and source URL of each added or modified module before
   * evaluating that module. Deleted modules are not reported. An error thrown
   * by a listener is logged with `console.error` and does not stop the update.
   * Listeners are shared by every copy of `metro-runtime` in the same bundle,
   * so a client created from one copy notifies listeners registered through
   * another. Returns a subscription whose `remove` unregisters the listener.
   */
  static addModuleUpdateListener(
    listener: HmrModuleUpdateListener,
  ): HmrModuleUpdateSubscription {
    const entry = {listener};
    moduleUpdateRegistry.listeners.add(entry);
    return {
      remove: () => {
        moduleUpdateRegistry.listeners.delete(entry);
      },
    };
  }

  /**
   * Returns whether a client that notifies module update listeners exists in
   * this bundle. A client created by a copy of `metro-runtime` that predates
   * `addModuleUpdateListener` does not count, so a consumer can check this
   * before it relies on its listener. It is `false` until a client is
   * constructed, i.e. during the whole evaluation of the bundle, so a consumer
   * that registers at startup should check it later, e.g. when it needs an
   * update that did not arrive, not right after registering.
   */
  static hasModuleUpdateClient(): boolean {
    return moduleUpdateRegistry.clients > 0;
  }

  _isEnabled: boolean = false;
  _pendingUpdate: HmrUpdate | null = null;
  _queue: Array<string> = [];
  _state: SocketState = 'opening';
  _ws: WebSocket;
  _heartbeatTimer: ?ReturnType<typeof setInterval> = null;
  _isCountedInRegistry: boolean = true;

  constructor(url: string) {
    super();
    moduleUpdateRegistry.clients++;

    HMRClientOnUpdate.push(inject);

    // Access the global WebSocket object only after enabling the client,
    // since some polyfills do the initialization lazily.
    this._ws = new global.WebSocket(url);
    this._ws.onopen = () => {
      this._state = 'open';
      this._startHeartbeat();
      this.emit('open');
      this._flushQueue();
    };
    this._ws.onerror = error => {
      this.emit('connection-error', error);
    };
    this._ws.onclose = closeEvent => {
      this._state = 'closed';
      this._stopHeartbeat();
      this.emit('close', closeEvent);
    };
    this._ws.onmessage = message => {
      const data: HmrMessage = JSON.parse(String(message.data));

      switch (data.type) {
        case 'heartbeat':
          // Not exposed to consumers
          break;

        case 'bundle-registered':
          this.emit('bundle-registered');
          break;

        case 'update-start':
          this.emit('update-start', data.body);
          break;

        case 'update':
          this.emit('update', data.body);
          break;

        case 'update-done':
          this.emit('update-done', data.body);
          break;

        case 'error':
          this.emit('error', data.body);
          break;

        default:
          this.emit('error', {type: 'unknown-message', message: data});
      }
    };

    this.on('update', (update: HmrUpdate) => {
      if (this._isEnabled) {
        injectUpdate(update);
      } else if (this._pendingUpdate == null) {
        this._pendingUpdate = update;
      } else {
        this._pendingUpdate = mergeUpdates(this._pendingUpdate, update);
      }
    });
  }

  close(): void {
    if (this._isCountedInRegistry) {
      this._isCountedInRegistry = false;
      moduleUpdateRegistry.clients--;
    }
    this._ws.close();
  }

  send(message: string): void {
    switch (this._state) {
      case 'opening':
        this._queue.push(message);
        break;
      case 'open':
        this._ws.send(message);
        break;
      case 'closed':
        // Ignore.
        break;
      default:
        throw new Error('[WebSocketHMRClient] Unknown state: ' + this._state);
    }
  }

  _flushQueue(): void {
    this._queue.forEach(message => this.send(message));
    this._queue.length = 0;
  }

  _startHeartbeat(): void {
    this._stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      if (this._state === 'open') {
        this._ws.send('{"type":"heartbeat"}');
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  _stopHeartbeat(): void {
    if (this._heartbeatTimer != null) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  enable() {
    this._isEnabled = true;
    const update = this._pendingUpdate;
    this._pendingUpdate = null;
    if (update != null) {
      injectUpdate(update);
    }
  }

  disable() {
    this._isEnabled = false;
  }

  isEnabled(): boolean {
    return this._isEnabled;
  }

  hasPendingUpdates(): boolean {
    return this._pendingUpdate != null;
  }
}

function mergeUpdates(base: HmrUpdate, next: HmrUpdate): HmrUpdate {
  const addedIDs = new Set<number>();
  const deletedIDs = new Set<number>();
  const moduleMap = new Map<number, HmrModule>();

  // Fill in the temporary maps and sets from both updates in their order.
  applyUpdateLocally(base);
  applyUpdateLocally(next);

  function applyUpdateLocally(update: HmrUpdate) {
    update.deleted.forEach(id => {
      if (addedIDs.has(id)) {
        addedIDs.delete(id);
      } else {
        deletedIDs.add(id);
      }
      moduleMap.delete(id);
    });
    update.added.forEach(item => {
      const id = item.module[0];
      if (deletedIDs.has(id)) {
        deletedIDs.delete(id);
      } else {
        addedIDs.add(id);
      }
      moduleMap.set(id, item);
    });
    update.modified.forEach(item => {
      const id = item.module[0];
      moduleMap.set(id, item);
    });
  }

  // Now reconstruct a unified update from our in-memory maps and sets.
  // Applying it should be equivalent to applying both of them individually.
  const result = {
    isInitialUpdate: next.isInitialUpdate,
    revisionId: next.revisionId,
    added: [] as Array<HmrModule>,
    modified: [] as Array<HmrModule>,
    deleted: [] as Array<number>,
  };
  deletedIDs.forEach(id => {
    result.deleted.push(id);
  });
  moduleMap.forEach((item, id) => {
    if (deletedIDs.has(id)) {
      return;
    }

    if (addedIDs.has(id)) {
      result.added.push(item);
    } else {
      result.modified.push(item);
    }
  });
  return result;
}

module.exports = HMRClient;
