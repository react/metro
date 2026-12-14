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

import type {WatchmanClockSpec} from '../flow-types';
import type {WatcherOptions} from './common';
import type {
  Client,
  WatchmanClockResponse,
  WatchmanFileChange,
  WatchmanQuery,
  WatchmanSubscribeResponse,
  WatchmanSubscriptionEvent,
  WatchmanWatchResponse,
} from 'fb-watchman';

import normalizePathSeparatorsToPosix from '../lib/normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from '../lib/normalizePathSeparatorsToSystem';
import relativePathWithin from '../lib/relativePathWithin';
import {formatResourceLimit, getResourceLimit} from '../lib/resourceLimits';
import {AbstractWatcher} from './AbstractWatcher';
import * as common from './common';
import RecrawlWarning from './RecrawlWarning';
import debugModule from 'debug';
import watchman from 'fb-watchman';
import invariant from 'invariant';
import assert from 'node:assert';
import {createHash} from 'node:crypto';

const debug = debugModule('Metro:WatchmanWatcher');

const DELETE_EVENT = common.DELETE_EVENT;
const RECRAWL_EVENT = common.RECRAWL_EVENT;
const TOUCH_EVENT = common.TOUCH_EVENT;
const SUB_PREFIX = 'metro-file-map';

// The path Watchman was handling when it hit an error it can't recover from,
// in the error it then answers every command with.
const POISONED_PATH = /^The triggering condition was at .*?: \w+\((.*)\) -> /m;

// Delays before each attempt to reconnect after the connection to Watchman is
// lost. The first is immediate, since a clean shutdown (e.g. an upgrade) is
// usually followed by a server that's ready at once. After the last fails, the
// error is reported.
const RECONNECT_DELAYS_MS: ReadonlyArray<number> = [0, 1000, 2000, 4000, 8000];

/**
 * Watches `dir`.
 */
export default class WatchmanWatcher extends AbstractWatcher {
  #client: Client;
  readonly subscriptionName: string;
  #watchProjectInfo: ?Readonly<{
    relativePath: string,
    root: string,
  }>;
  readonly #watchmanDeferStates: ReadonlyArray<string>;
  #deferringStates: ?Set<string> = null;
  #didWarnPoisoned: boolean = false;
  // Clocks captured by the crawl, keyed by absolute (posix-separated) Watchman
  // watch root. Consumed by the initial subscription only.
  #clocks: ?Map<string, WatchmanClockSpec>;
  // The latest clock up to which every change has been reported, and its
  // (posix-separated) watch root. A reconnection subscribes since it.
  #lastClock: ?Readonly<{watchRoot: string, clock: string}> = null;
  #reconnectTimeout: ?ReturnType<typeof setTimeout> = null;
  #stopped: boolean = false;

  constructor(dir: string, opts: WatcherOptions) {
    const {watchmanDeferStates, clocks, ...baseOpts} = opts;
    super(dir, baseOpts);

    this.#watchmanDeferStates = watchmanDeferStates;
    this.#clocks = clocks ?? null;

    // Use a unique subscription name per process per watched directory
    const watchKey = createHash('md5').update(this.root).digest('hex');
    const readablePath = this.root
      .replace(/[\/\\]/g, '-') // \ and / to -
      .replace(/[^\-\w]/g, ''); // Remove non-word/hyphen
    this.subscriptionName = `${SUB_PREFIX}-${process.pid}-${readablePath}-${watchKey}`;
  }

  async startWatching(): Promise<void> {
    await this.#connect();
  }

  /**
   * Connect to Watchman, run `watch-project` on the root and subscribe to
   * changes. Resolves once subscribed, to whether the subscription resumes
   * from the last clock seen on a previous connection. Rejects if any step
   * fails or the connection is lost first.
   */
  #connect(): Promise<boolean> {
    return new Promise((resolve, reject) =>
      this.#init(resolve, error => {
        this.#endClient(this.#client);
        reject(error);
      }),
    );
  }

  /**
   * Run the watchman `watch` command on the root and subscribe to changes.
   */
  #init(
    onReady: (resumed: boolean) => void,
    onInitError: (error: Error) => void,
  ) {
    this.#endClient(this.#client);

    const self = this;
    const client = new watchman.Client();
    this.#client = client;
    let ready = false;
    let resumed = false;
    // Report only the first failure. Ending the client fails its pending
    // commands too.
    let failed = false;
    const onError = (error: Error) => {
      if (!failed) {
        failed = true;
        onInitError(error);
      }
    };
    // fb-watchman reports a broken connection as 'error', a closed one as
    // 'end', and sometimes both.
    const onConnectionLost = (error: Error) => {
      if (this.#client !== client || this.#stopped) {
        return;
      }
      if (ready) {
        this.#endClient(client);
        this.#reconnect(error);
      } else {
        onError(error);
      }
    };
    client.on('error', error => onConnectionLost(error));
    client.on('end', () =>
      onConnectionLost(new Error('The connection to Watchman was closed.')),
    );
    client.on('subscription', changeEvent =>
      this.#handleChangeEvent(changeEvent),
    );

    this.#watchProjectInfo = null;

    function getWatchRoot() {
      return self.#watchProjectInfo ? self.#watchProjectInfo.root : self.root;
    }

    function onWatchProject(error: ?Error, resp: WatchmanWatchResponse) {
      if (error) {
        onError(error);
        return;
      }
      debug('Received watch-project response: %s', resp.relative_path);

      handleWarning(resp);

      // NB: Watchman outputs posix-separated paths even on Windows, convert
      // them to system-native separators.
      self.#watchProjectInfo = {
        relativePath: resp.relative_path
          ? normalizePathSeparatorsToSystem(resp.relative_path)
          : '',
        root: normalizePathSeparatorsToSystem(resp.watch),
      };

      // If the crawl gave us a clock for this watch root, subscribe `since`
      // it, so that changes made between the crawl and this subscription are
      // reported rather than missed. Reconnecting, subscribe since the last
      // clock seen, for the same reason. Otherwise request a fresh clock.
      const watchRoot = normalizePathSeparatorsToPosix(resp.watch);
      const lastClock = self.#lastClock;
      const resumeClock =
        lastClock != null && lastClock.watchRoot === watchRoot
          ? lastClock.clock
          : null;
      const sinceClock = self.#clocks?.get(watchRoot) ?? resumeClock;
      resumed = resumeClock != null;
      self.#clocks = null;
      if (sinceClock != null) {
        subscribe(sinceClock);
      } else {
        client.command(['clock', getWatchRoot()], onClock);
      }
    }

    function onClock(error: ?Error, resp: WatchmanClockResponse) {
      if (error) {
        onError(error);
        return;
      }

      debug('Received clock response: %s', resp.clock);
      handleWarning(resp);
      subscribe(resp.clock);
    }

    function subscribe(since: WatchmanClockSpec) {
      const watchProjectInfo = self.#watchProjectInfo;

      invariant(
        watchProjectInfo != null,
        'watch-project response should have been set before subscribing',
      );

      if (typeof since === 'string') {
        self.#lastClock = {
          watchRoot: normalizePathSeparatorsToPosix(watchProjectInfo.root),
          clock: since,
        };
      }

      const options: WatchmanQuery = {
        fields: ['name', 'exists', 'new', 'type', 'size', 'mtime_ms'],
        since,
        defer: self.#watchmanDeferStates,
        // A fresh instance is reported as a recrawl, not a list of every file.
        empty_on_fresh_instance: true,
        relative_root: watchProjectInfo.relativePath,
      };

      client.command(
        ['subscribe', getWatchRoot(), self.subscriptionName, options],
        onSubscribe,
      );
    }

    const onSubscribe = (error: ?Error, resp: WatchmanSubscribeResponse) => {
      if (error) {
        onError(error);
        return;
      }
      debug('Received subscribe response: %s', resp.subscribe);

      handleWarning(resp);

      if (resp['asserted-states'] != null) {
        this.#deferringStates = new Set(resp['asserted-states']);
      }

      ready = true;
      onReady(resumed);
    };

    client.command(['watch-project', getWatchRoot()], onWatchProject);
  }

  /**
   * Stop using a client, ending its connection.
   */
  #endClient(client: ?Client): void {
    if (client == null) {
      return;
    }
    stopClient(client);
  }

  /**
   * The connection to Watchman was lost. Reconnect, retrying with backoff, and
   * subscribe since the last clock seen, so that nothing changed in between is
   * missed. A Watchman that restarted has forgotten that clock, and reports a
   * fresh instance, which is reported as a recrawl of the root. Reports the
   * error if every attempt fails.
   */
  #reconnect(error: Error, attempt: number = 0): void {
    if (this.#stopped) {
      return;
    }
    if (attempt >= RECONNECT_DELAYS_MS.length) {
      this.emitError(error);
      return;
    }
    debug(
      'Reconnecting to Watchman (attempt %d) after: %s',
      attempt + 1,
      error.message,
    );
    this.#reconnectTimeout = setTimeout(() => {
      this.#reconnectTimeout = null;
      if (this.#stopped) {
        return;
      }
      this.#connect().then(
        resumed => {
          if (!resumed) {
            // No clock to resume from, so changes made while disconnected
            // are unknown.
            this.emitFileEvent({event: RECRAWL_EVENT, relativePath: ''});
          }
        },
        (attemptError: Error) => this.#reconnect(attemptError, attempt + 1),
      );
    }, RECONNECT_DELAYS_MS[attempt]);
  }

  /**
   * Handles a change event coming from the subscription.
   */
  #handleChangeEvent(resp: WatchmanSubscriptionEvent) {
    debug(
      'Received subscription response: %s (fresh: %s, files: %s, enter: %s, leave: %s, clock: %s)',
      resp.subscription,
      resp.is_fresh_instance,
      resp.files?.length,
      resp['state-enter'],
      resp['state-leave'],
      resp.clock,
    );

    assert.equal(
      resp.subscription,
      this.subscriptionName,
      'Invalid subscription event.',
    );

    // Watchman ends a subscription when its watch ends, e.g. when the watch
    // root is deleted.
    if (resp.canceled === true) {
      this.emitRootLost();
      return;
    }

    if (resp.is_fresh_instance) {
      // Watchman can't say what changed since the clock we subscribed from,
      // eg because it restarted or the watch was dropped in the meantime.
      // Have the file map reconcile the whole root instead.
      const rawClock = resp.clock;
      this.emitFileEvent({
        event: RECRAWL_EVENT,
        clock:
          typeof rawClock === 'string' && this.#watchProjectInfo != null
            ? ([this.#watchProjectInfo.root, rawClock] as [string, string])
            : undefined,
        relativePath: '',
      });
    } else if (Array.isArray(resp.files)) {
      resp.files.forEach(change => this.#handleFileChange(change, resp.clock));
      if (
        resp.files.some(
          ({exists, new: isNew, type}) =>
            exists === true && isNew === true && type === 'd',
        )
      ) {
        this.#checkNewDirectoriesWatched();
      }
    }
    this.#recordClock(resp.clock);
    const {'state-enter': stateEnter, 'state-leave': stateLeave} = resp;
    if (
      stateEnter != null &&
      (this.#watchmanDeferStates ?? []).includes(stateEnter)
    ) {
      this.#deferringStates?.add(stateEnter);
      debug(
        'Watchman reports "%s" just started. Filesystem notifications are paused.',
        stateEnter,
      );
    }
    if (
      stateLeave != null &&
      (this.#watchmanDeferStates ?? []).includes(stateLeave)
    ) {
      this.#deferringStates?.delete(stateLeave);
      debug(
        'Watchman reports "%s" ended. Filesystem notifications resumed.',
        stateLeave,
      );
    }
  }

  /**
   * If Watchman runs out of inotify watches or open files when it finds a new
   * directory, it doesn't watch that directory, and reports nothing to
   * subscribers. From then on it answers every command with an error, so send
   * one to find out.
   */
  #checkNewDirectoriesWatched() {
    const client = this.#client;
    const watchRoot = this.#watchProjectInfo?.root;
    if (client == null || watchRoot == null) {
      return;
    }
    client.command(['clock', watchRoot], (error: ?Error) => {
      if (error == null || this.#client !== client || this.#stopped) {
        return;
      }
      const failedPath = error.message.match(POISONED_PATH)?.[1];
      if (failedPath == null) {
        // Any other failure is of the connection, which is handled elsewhere.
        return;
      }
      if (
        relativePathWithin(
          watchRoot,
          normalizePathSeparatorsToSystem(failedPath),
        ) != null
      ) {
        this.emitError(error);
      } else if (!this.#didWarnPoisoned) {
        // Watchman only reports the first directory it failed to watch, so
        // there may be others in this root.
        this.#didWarnPoisoned = true;
        const limit = getResourceLimit(error);
        console.warn(
          `metro-file-map: Watchman failed to watch ${failedPath}, so it may ` +
            `also miss changes to new directories in ${watchRoot}.` +
            (limit != null ? formatResourceLimit(limit) : ''),
        );
      }
    });
  }

  /**
   * Handles a single change event record.
   */
  #handleFileChange(
    changeDescriptor: WatchmanFileChange,
    rawClock: WatchmanSubscriptionEvent['clock'],
  ) {
    const self = this;
    const watchProjectInfo = self.#watchProjectInfo;

    invariant(
      watchProjectInfo != null,
      'watch-project response should have been set before receiving subscription events',
    );

    const {
      name: relativePosixPath,
      new: isNew = false,
      exists = false,
      type,
      mtime_ms,
      size,
    } = changeDescriptor;

    // Watchman emits posix-separated paths on Windows, which is inconsistent
    // with other watchers. Normalize to system-native separators.
    const relativePath = normalizePathSeparatorsToSystem(relativePosixPath);

    debug(
      'Handling change to: %s (new: %s, exists: %s, type: %s)',
      relativePath,
      isNew,
      exists,
      type,
    );

    // Ignore files of an unrecognized type
    if (type != null && !(type === 'f' || type === 'd' || type === 'l')) {
      return;
    }

    if (
      this.doIgnore(relativePath) ||
      !common.isIncluded(type, this.included, relativePath)
    ) {
      return;
    }

    const clock =
      typeof rawClock === 'string' && this.#watchProjectInfo != null
        ? ([this.#watchProjectInfo.root, rawClock] as [string, string])
        : undefined;

    if (!exists) {
      self.emitFileEvent({event: DELETE_EVENT, clock, relativePath});
    } else {
      invariant(
        type != null && mtime_ms != null && size != null,
        'Watchman file change event for "%s" missing some requested metadata. ' +
          'Got type: %s, mtime_ms: %s, size: %s',
        relativePath,
        type,
        mtime_ms,
        size,
      );

      if (
        // Change event on dirs are mostly useless.
        !(type === 'd' && !isNew)
      ) {
        const mtime = Number(mtime_ms);
        self.emitFileEvent({
          event: TOUCH_EVENT,
          clock,
          relativePath,
          metadata: {
            modifiedTime: mtime !== 0 ? mtime : null,
            size,
            type,
          },
        });
      }
    }
  }

  /**
   * Record the clock of a subscription result, every change up to which has
   * now been reported.
   */
  #recordClock(rawClock: unknown): void {
    const watchProjectInfo = this.#watchProjectInfo;
    let clock = null;
    if (typeof rawClock === 'string') {
      clock = rawClock;
    } else if (
      rawClock != null &&
      typeof rawClock === 'object' &&
      typeof rawClock.clock === 'string'
    ) {
      clock = rawClock.clock;
    }
    if (clock != null && watchProjectInfo != null) {
      this.#lastClock = {
        watchRoot: normalizePathSeparatorsToPosix(watchProjectInfo.root),
        clock,
      };
    }
  }

  /**
   * Closes the watcher.
   */
  async stopWatching(): Promise<void> {
    this.#stopped = true;
    if (this.#reconnectTimeout != null) {
      clearTimeout(this.#reconnectTimeout);
      this.#reconnectTimeout = null;
    }
    await super.stopWatching();
    this.#endClient(this.#client);
    this.#deferringStates = null;
  }

  getPauseReason(): ?string {
    if (this.#deferringStates == null || this.#deferringStates.size === 0) {
      return null;
    }
    const states = [...this.#deferringStates];
    if (states.length === 1) {
      return `The watch is in the '${states[0]}' state.`;
    }
    return `The watch is in the ${states
      .slice(0, -1)
      .map(s => `'${s}'`)
      .join(', ')} and '${states[states.length - 1]}' states.`;
  }
}

// fb-watchman can finish socket discovery after end(). Retain only handlers
// which close that late connection, without retaining the watcher or listeners.
function stopClient(client: Client): void {
  client.removeAllListeners();
  client.on('connect', () => client.end());
  client.on('error', () => client.end());
  client.end();
}

/**
 * Handles a warning in the watchman resp object.
 */
function handleWarning(resp: Readonly<{warning?: unknown, ...}>) {
  if ('warning' in resp) {
    if (RecrawlWarning.isRecrawlWarningDupe(resp.warning)) {
      return true;
    }
    console.warn(resp.warning);
    return true;
  } else {
    return false;
  }
}
