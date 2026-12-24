/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import type {
  WatcherBackend,
  WatcherBackendChangeEvent,
  WatcherBackendChangeEventWithoutRoot,
  WatcherBackendOptions,
  WatcherIncludedFiles,
} from '../flow-types';

import {getDirectoryIdentity} from '../lib/directoryIdentity';
import {LOST_EVENT, posixPathMatchesPattern} from './common';
import EventEmitter from 'node:events';
import * as path from 'node:path';
import {Timeout, clearTimeout, setTimeout} from 'node:timers';

// How often `pollRoot` checks that the root is the directory recorded.
const ROOT_POLL_INTERVAL = 1000;

export type Listeners = Readonly<{
  onFileEvent: (event: WatcherBackendChangeEvent) => void,
  onError: (error: Error) => void,
}>;

// A path may be recovered (watched again and recrawled) at most this many
// times within the window. Beyond that its watch keeps failing, so the error
// is reported instead of looping on recovery.
const MAX_RECOVERIES = 3;
const RECOVERY_WINDOW_MS = 60000;

export class AbstractWatcher implements WatcherBackend {
  readonly root: string;
  readonly ignored: ?RegExp;
  readonly included: ?WatcherIncludedFiles;
  readonly doIgnore: (path: string) => boolean;

  #emitter: EventEmitter = new EventEmitter();
  #rootIdentity: ?string = null;
  // Recent recovery times, by root-relative path.
  readonly #recoveries: Map<string, Array<number>> = new Map();
  // Root-relative paths being recovered.
  readonly #recovering: Set<string> = new Set();
  #rootLost: boolean = false;
  #rootPollTimeout: ?Timeout = null;
  #stopped: boolean = false;

  /**
   * Whether a watch reports every change made after `startWatching` resolves.
   * If not, `Watcher` confirms each watch with a change of its own before
   * relying on it.
   */
  static isLiveOnStart(): boolean {
    return true;
  }

  /**
   * Whether `startWatching` may be called again once the root has been lost,
   * because a watch is of the root's path, whichever directory is there.
   * `Watcher` keeps such a backend, instead of stopping it, until the root is
   * watched again.
   */
  static isRestartable(): boolean {
    return false;
  }

  constructor(dir: string, opts: WatcherBackendOptions) {
    const {ignored, included} = opts;
    this.ignored = ignored;
    this.included = included;
    this.doIgnore = ignored
      ? (filePath: string) => posixPathMatchesPattern(ignored, filePath)
      : () => false;

    this.root = path.resolve(dir);
  }

  onFileEvent(
    listener: (event: WatcherBackendChangeEvent) => void,
  ): () => void {
    this.#emitter.on('fileevent', listener);
    return () => {
      this.#emitter.removeListener('fileevent', listener);
    };
  }

  onError(listener: (error: Error) => void): () => void {
    this.#emitter.on('error', listener);
    return () => {
      this.#emitter.removeListener('error', listener);
    };
  }

  async startWatching(): Promise<void> {
    // Must be implemented by subclasses
  }

  async stopWatching(): Promise<void> {
    this.#stopped = true;
    if (this.#rootPollTimeout != null) {
      clearTimeout(this.#rootPollTimeout);
      this.#rootPollTimeout = null;
    }
    this.#emitter.removeAllListeners();
  }

  emitFileEvent(event: WatcherBackendChangeEventWithoutRoot) {
    if (this.#rootLost) {
      return;
    }
    if (event.event === LOST_EVENT) {
      this.#rootLost = true;
    }
    this.#emitter.emit('fileevent', {
      ...event,
      root: this.root,
    });
  }

  /**
   * Record which directory the root is, before watching it. If it is not a
   * directory, reports the root lost and resolves to false, and a subclass
   * should not watch it.
   */
  async recordRootIdentity(): Promise<boolean> {
    this.#rootLost = false;
    this.#rootIdentity = await getDirectoryIdentity(this.root);
    if (this.#rootIdentity == null) {
      this.emitRootLost();
      return false;
    }
    return true;
  }

  /**
   * Whether the root is no longer the directory recorded by
   * `recordRootIdentity`, i.e. it has been deleted, or replaced by another
   * directory, e.g. one moved into its place.
   */
  async isRootLost(): Promise<boolean> {
    const identity = await getDirectoryIdentity(this.root);
    return identity == null || identity !== this.#rootIdentity;
  }

  /**
   * Report the root lost if it is no longer the directory recorded.
   */
  async checkRoot(): Promise<void> {
    if (await this.isRootLost()) {
      this.emitRootLost();
    }
  }

  /**
   * Check the root periodically until watching stops, for a backend that may
   * not be told when the root moves with an ancestor.
   */
  pollRoot(): void {
    this.#rootPollTimeout ??= setTimeout(() => {
      void this.checkRoot().then(() => {
        this.#rootPollTimeout = null;
        if (!this.#stopped) {
          this.pollRoot();
        }
      });
    }, ROOT_POLL_INTERVAL).unref();
  }

  /**
   * Report that the root is no longer watched. Nothing is reported after this,
   * unless watching starts again.
   */
  emitRootLost() {
    this.emitFileEvent({event: LOST_EVENT, relativePath: ''});
  }

  /**
   * Recover from an error that leaves what has changed under a root-relative
   * path uncertain, e.g. a watch that failed, or an entry that couldn't be
   * read. `resync` watches the path again if need be, then emits a recrawl of
   * it, so that nothing is missed in between. A root that is gone or replaced
   * is reported lost instead. The error is reported if the path has already
   * been recovered too often recently.
   *
   * Any recovery of the path under way covers an entry that couldn't be read,
   * since it is yet to recrawl. It doesn't cover a watch that failed, which may
   * be the one it has just opened.
   */
  async recover(
    relativePath: string,
    error: Error,
    resync: () => Promise<void> | void,
    {watchFailed}: Readonly<{watchFailed: boolean}>,
  ): Promise<void> {
    if (this.#stopped || (!watchFailed && this.#recovering.has(relativePath))) {
      return;
    }
    const now = Date.now();
    const recent = (this.#recoveries.get(relativePath) ?? []).filter(
      time => now - time < RECOVERY_WINDOW_MS,
    );
    if (recent.length >= MAX_RECOVERIES) {
      this.emitError(error);
      return;
    }
    this.#recoveries.set(relativePath, [...recent, now]);
    this.#recovering.add(relativePath);
    try {
      if (await this.isRootLost()) {
        this.emitRootLost();
      } else if (!this.#stopped) {
        await resync();
      }
    } finally {
      this.#recovering.delete(relativePath);
    }
  }

  /**
   * Report an error the backend could not recover from, after which changes
   * may be missed. Errors raised once the backend has stopped, e.g. by work
   * still in flight, are dropped.
   */
  emitError(error: Error) {
    if (this.#stopped) {
      return;
    }
    this.#emitter.emit('error', error);
  }

  getPauseReason(): ?string {
    return null;
  }
}
