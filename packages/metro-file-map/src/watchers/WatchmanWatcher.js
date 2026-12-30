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

import type {ChangeEventClock, WatchmanClockSpec} from '../flow-types';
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

import canWatchmanSync from '../lib/canWatchmanSync';
import normalizePathSeparatorsToPosix from '../lib/normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from '../lib/normalizePathSeparatorsToSystem';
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

// How long Watchman may take to catch up with the disk before it gives a clock.
const CLOCK_SYNC_TIMEOUT_MS = 10000;

/**
 * Watches `dir`.
 */
export default class WatchmanWatcher extends AbstractWatcher {
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  #client: Client;
  #closed: boolean = false;
  readonly subscriptionName: string;
  #watchProjectInfo: ?Readonly<{
    relativePath: string,
    root: string,
  }>;
  readonly #watchmanDeferStates: ReadonlyArray<string>;
  #deferringStates: ?Set<string> = null;
  // Clocks captured by the crawl, keyed by absolute (posix-separated) Watchman
  // watch root. Consumed by the initial subscription only - a re-subscribe
  // after disconnection starts from a fresh clock as before.
  #clocks: ?Map<string, WatchmanClockSpec>;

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
    await new Promise((resolve, reject) => this.#init(resolve, reject));
  }

  /**
   * Run the watchman `watch` command on the root and subscribe to changes.
   */
  #init(onReady: () => void, onError: (error: Error) => void) {
    if (this.#client) {
      stopClient(this.#client);
    }

    const self = this;
    this.#client = new watchman.Client();
    let ready = false;
    this.#client.on('error', error => {
      if (ready) {
        this.emitError(error);
      } else {
        onError(error);
      }
    });
    this.#client.on('subscription', changeEvent =>
      this.#handleChangeEvent(changeEvent),
    );
    this.#client.on('end', () => {
      console.warn(
        '[metro-file-map] Warning: Lost connection to Watchman, reconnecting..',
      );
      self.#init(
        () => {},
        error => {
          if (!self.#closed) {
            self.emitError(error);
          }
        },
      );
    });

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
      // reported rather than missed. Otherwise request a fresh clock, once
      // Watchman has caught up with the disk, so that a change already made,
      // e.g. a file written just before addRoot(), is not reported against
      // a state that predates it.
      const sinceClock = self.#clocks?.get(
        normalizePathSeparatorsToPosix(resp.watch),
      );
      self.#clocks = null;
      if (sinceClock != null) {
        subscribe(sinceClock);
      } else {
        requestClock();
      }
    }

    function requestClock() {
      const client = self.#client;
      const watchRoot = getWatchRoot();
      if (!canWatchmanSync(watchRoot)) {
        client.command(['clock', watchRoot], onClock);
        return;
      }
      client.command(
        ['clock', watchRoot, {sync_timeout: CLOCK_SYNC_TIMEOUT_MS}],
        (error, resp) => {
          if (error) {
            debug('Could not sync %s: %s', watchRoot, error.message);
            client.command(['clock', watchRoot], onClock);
          } else {
            onClock(null, resp);
          }
        },
      );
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

      const options: WatchmanQuery = {
        fields: ['name', 'exists', 'new', 'type', 'size', 'mtime_ms'],
        since,
        defer: self.#watchmanDeferStates,
        // A fresh instance is reported as a recrawl, not a list of every file.
        empty_on_fresh_instance: true,
        relative_root: watchProjectInfo.relativePath,
      };

      self.#client.command(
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
      onReady();
    };

    self.#client.command(['watch-project', getWatchRoot()], onWatchProject);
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

    const clock =
      typeof resp.clock === 'string' && this.#watchProjectInfo != null
        ? ([this.#watchProjectInfo.root, resp.clock] as [string, string])
        : undefined;
    if (resp.is_fresh_instance) {
      // Watchman can't say what changed since the clock we subscribed from,
      // e.g. because it restarted or the watch was dropped in the meantime.
      // Have the file map reconcile the whole root instead.
      this.emitFileEvent({event: RECRAWL_EVENT, clock, relativePath: ''});
    } else if (Array.isArray(resp.files)) {
      resp.files.forEach(change => this.#handleFileChange(change, clock));
    }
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
   * Handles a single change event record.
   */
  #handleFileChange(
    changeDescriptor: WatchmanFileChange,
    clock?: ChangeEventClock,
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
   * Closes the watcher.
   */
  async stopWatching(): Promise<void> {
    this.#closed = true;
    await super.stopWatching();
    if (this.#client) {
      stopClient(this.#client);
    }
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
  const {socket} = client;
  client.end();
  // end() leaves the connection open until Watchman has answered any command
  // under way, e.g. for as long as it takes to sync.
  socket?.destroy();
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
