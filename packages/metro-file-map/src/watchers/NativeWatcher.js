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
  WatcherBackendChangeEventWithoutRoot,
  WatcherIncludedFiles,
} from '../flow-types';
import type {FSWatcher} from 'node:fs';

import {getResourceLimit} from '../lib/resourceLimits';
import {AbstractWatcher} from './AbstractWatcher';
import {LOST_EVENT, getWatchRoot, isIncluded, typeFromStat} from './common';
import debugModule from 'debug';
import {promises as fsPromises, watch} from 'node:fs';
import {platform} from 'node:os';
import * as path from 'node:path';
import {Timeout, clearTimeout, setTimeout} from 'node:timers';

const debug = debugModule('Metro:NativeWatcher');

const TOUCH_EVENT = 'touch';
const DELETE_EVENT = 'delete';
const RECRAWL_EVENT = 'recrawl';

// FSEvents reports nothing to a watch whose ancestor directory is deleted, so
// the root is also checked this often.
const ROOT_CHECK_INTERVAL = 1000;

/**
 * NativeWatcher uses Node's native fs.watch API with recursive: true.
 *
 * Supported on macOS (and potentially Windows), because both natively have a
 * concept of recursive watching, via FSEvents and ReadDirectoryChangesW
 * respectively. Notably Linux lacks this capability at the OS level.
 *
 * Node.js has at times supported the `recursive` option to fs.watch on Linux
 * by walking the directory tree and creating a watcher on each directory, but
 * this fits poorly with the synchronous `watch` API - either it must block for
 * arbitrarily large IO, or it may drop changes after `watch` returns. See:
 * https://github.com/nodejs/node/issues/48437
 *
 * Therefore, we retain a fallback to our own application-level recursive
 * FallbackWatcher for Linux, which has async `startWatching`.
 *
 * On Windows, this watcher could be used in principle, but needs work around
 * some Windows-specific edge cases handled in FallbackWatcher, like
 * deduping file change events, ignoring directory changes, and handling EPERM.
 */
export default class NativeWatcher extends AbstractWatcher {
  #fsWatcher: ?FSWatcher;
  #rootCheckTimeout: ?Timeout = null;
  #stopped: boolean = false;

  /**
   * Promise chain to emit events in the order they were received.
   */
  #emitQueue: Promise<void> = Promise.resolve();

  static isSupported(): boolean {
    return platform() === 'darwin';
  }

  // fs.watch can return before any changes are reported: libuv starts the
  // FSEvents stream on another thread, and the stream reports only changes
  // made after it starts.
  static isLiveOnStart(): boolean {
    return false;
  }

  constructor(
    dir: string,
    opts: Readonly<{
      ignored: ?RegExp,
      included: ?WatcherIncludedFiles,
      ...
    }>,
  ) {
    if (!NativeWatcher.isSupported()) {
      throw new Error('This watcher can only be used on macOS');
    }
    super(dir, opts);
  }

  async startWatching(): Promise<void> {
    if (!(await this.recordRootIdentity())) {
      this.emitRootLost();
      return;
    }
    this.#watch();
    debug('Watching %s', this.root);
    this.#scheduleRootCheck();
  }

  #watch(): void {
    const fsWatcher = watch(
      getWatchRoot(this.root),
      {
        // Don't hold the process open if we forget to close()
        persistent: false,
        // FSEvents or ReadDirectoryChangesW should mean this is cheap and
        // ~instant on macOS or Windows.
        recursive: true,
      },
      (event, relativePath) => {
        // Start handling immediately so that stats are gathered concurrently
        // and as close as possible to the event, but emit in arrival order.
        const settled = this.#handleEvent(event, relativePath).then(
          change => ({change, error: null}),
          (error: Error) => ({change: null, error}),
        );
        const emitted = this.#emitQueue.then(() =>
          settled.then(({change, error}) => {
            if (error != null) {
              throw error;
            }
            if (change != null) {
              this.emitFileEvent(change);
            }
          }),
        );
        // Report failures outside the queue, so that a throwing emitError
        // (e.g. with no error listener) can't suppress later events.
        this.#emitQueue = emitted.catch(() => {});
        emitted.catch(error => {
          this.emitError(error);
        });
      },
    );
    fsWatcher.on('error', error => {
      this.#recoverWatch(fsWatcher, error);
    });
    this.#fsWatcher = fsWatcher;
  }

  /**
   * The root's watch failed, and Node has closed it. It may have missed
   * changes, so watch the root again, then have the file map recrawl it. A
   * root that is gone or replaced is reported lost instead. Watch limits, and
   * a watch that keeps failing, are reported as errors.
   */
  #recoverWatch(fsWatcher: FSWatcher, error: Error): void {
    if (this.#stopped || this.#fsWatcher !== fsWatcher) {
      return;
    }
    this.#fsWatcher = null;
    if (getResourceLimit(error) != null || !this.allowRecovery('')) {
      this.emitError(error);
      return;
    }
    debug('Watching %s again after an error: %s', this.root, error.message);
    this.isRootLost().then(
      lost => {
        if (this.#stopped) {
          return;
        }
        if (lost) {
          this.emitRootLost();
          return;
        }
        this.#watch();
        // After any events already queued.
        this.#emitQueue = this.#emitQueue.then(() => {
          this.emitFileEvent({event: RECRAWL_EVENT, relativePath: ''});
        });
      },
      (checkError: Error) => this.emitError(checkError),
    );
  }

  #scheduleRootCheck() {
    this.#rootCheckTimeout = setTimeout(() => {
      void this.isRootLost().then(lost => {
        if (this.#stopped) {
          return;
        }
        if (lost) {
          // In order after any events already being handled.
          this.#emitQueue = this.#emitQueue.then(() => this.emitRootLost());
        } else {
          this.#scheduleRootCheck();
        }
      });
    }, ROOT_CHECK_INTERVAL).unref();
  }

  /**
   * End watching.
   */
  async stopWatching(): Promise<void> {
    this.#stopped = true;
    if (this.#rootCheckTimeout != null) {
      clearTimeout(this.#rootCheckTimeout);
    }
    await super.stopWatching();
    if (this.#fsWatcher) {
      this.#fsWatcher.close();
    }
  }

  /**
   * Resolve a raw `fs.watch` event into the event to emit for it, or `null` if
   * it should be dropped.
   */
  async #handleEvent(
    event: string,
    relativePath: string,
  ): Promise<?WatcherBackendChangeEventWithoutRoot> {
    // FSEvents reports a change to the watched directory itself, including its
    // deletion, or a directory moved into its place, under the directory's own
    // basename, and nothing for the files beneath it.
    if (
      relativePath === path.basename(this.root) &&
      (await this.isRootLost())
    ) {
      return {event: LOST_EVENT, relativePath: ''};
    }
    const absolutePath = path.resolve(this.root, relativePath);
    if (this.doIgnore(relativePath)) {
      debug(
        'Ignoring event "%s" on %s (root: %s)',
        event,
        relativePath,
        this.root,
      );
      return null;
    }
    debug(
      'Handling event "%s" on %s (root: %s)',
      event,
      relativePath,
      this.root,
    );

    try {
      const stat = await fsPromises.lstat(absolutePath);
      const type = typeFromStat(stat);

      // Ignore files of an unrecognized type
      if (!type) {
        return null;
      }

      if (!isIncluded(type, this.included, relativePath)) {
        return null;
      }

      // For directory "rename" events, notify that we need a recrawl since we
      // won't receive events for unmodified files underneath a moved (or
      // cloned) directory. Renames are fired by the OS on moves, clones, and
      // creations. We ignore "change" events because they indicate a change
      // to directory metadata, rather than its path or existence.
      if (type === 'd' && event === 'rename') {
        debug(
          'Directory rename detected on %s, requesting recrawl',
          relativePath,
        );
        return {
          event: RECRAWL_EVENT,
          relativePath,
        };
      }

      return {
        event: TOUCH_EVENT,
        relativePath,
        metadata: {
          type,
          modifiedTime: stat.mtime.getTime(),
          size: stat.size,
        },
      };
    } catch (error) {
      // Gone, or a directory above it was replaced by a file.
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return {event: DELETE_EVENT, relativePath};
      }
      // What's at this path is unknown, so have its directory recrawled.
      const parent = path.dirname(relativePath);
      const parentPath = parent === '.' ? '' : parent;
      if (getResourceLimit(error) != null || !this.allowRecovery(parentPath)) {
        throw error;
      }
      debug('Recrawling %s after an error: %s', parentPath, error.message);
      return {event: RECRAWL_EVENT, relativePath: parentPath};
    }
  }
}
