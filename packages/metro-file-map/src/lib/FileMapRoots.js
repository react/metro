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

import type {Console, FileMapRoot} from '../flow-types';
import type {Watcher} from '../Watcher';
import type {ChangeQueue} from './ChangeQueue';
import type {DirectoryPoller} from './pollForDirectory';
import type TreeFS from './TreeFS';

import {getDirectoryIdentity} from './directoryIdentity';
import pollForDirectory from './pollForDirectory';
import relativePathWithin from './relativePathWithin';
import {RootPathUtils} from './RootPathUtils';
import * as path from 'node:path';

// How often to check whether a pending root's directory has appeared.
const POLL_INTERVAL = 250;

type RootRecord = {
  readonly absolutePath: string,
  readonly rootRelativePath: string,
  readonly dynamic: boolean,
  // The outermost root this one was within when added, if any. A contained root
  // has no watch of its own, and the status of its container.
  readonly container: ?RootRecord,
  // Whether the root's directory was missing, or couldn't be crawled or
  // watched, when last checked. Read only for a root with no container.
  pending: boolean,
  // Whether the file system counts this root among its roots, once its files,
  // or their absence, have been applied. A root within another is mapped
  // through it.
  mapped: boolean,
  // Checks for a pending root's directory to appear.
  poller: ?DirectoryPoller,
  // Settles once the root has been added.
  added: Promise<void>,
};

type FileMapRootsOptions = Readonly<{
  abortSignal: AbortSignal,
  changeQueue: ChangeQueue,
  configuredRoots: ReadonlyArray<FileMapRoot>,
  console: Console,
  fileSystem: TreeFS,
  rootDir: string,
  watch: boolean,
  watcher: Watcher,
}>;

/**
 * The roots of a built file map: those it was configured with, whose files it
 * already holds, and any added since.
 */
export class FileMapRoots {
  readonly #abortSignal: AbortSignal;
  readonly #changeQueue: ChangeQueue;
  readonly #console: Console;
  readonly #fileSystem: TreeFS;
  readonly #pathUtils: RootPathUtils;
  // Every root, by resolved path: those configured, then those added, in the
  // order added.
  readonly #records: Map<string, RootRecord> = new Map();
  #roots: ReadonlyArray<FileMapRoot>;
  readonly #watch: boolean;
  readonly #watcher: Watcher;

  constructor(options: FileMapRootsOptions) {
    this.#abortSignal = options.abortSignal;
    this.#changeQueue = options.changeQueue;
    this.#console = options.console;
    this.#fileSystem = options.fileSystem;
    this.#pathUtils = new RootPathUtils(options.rootDir);
    this.#roots = options.configuredRoots;
    this.#watch = options.watch;
    this.#watcher = options.watcher;
    options.abortSignal.addEventListener('abort', () => {
      for (const record of this.#records.values()) {
        record.poller?.stop();
      }
    });
    for (const {absolutePath, rootRelativePath} of options.configuredRoots) {
      this.#records.set(path.resolve(absolutePath), {
        absolutePath,
        rootRelativePath,
        dynamic: false,
        container: null,
        pending: false,
        mapped: true,
        poller: null,
        added: Promise.resolve(),
      });
    }
  }

  /** The same array is returned until the roots or their statuses change. */
  getRoots(): ReadonlyArray<FileMapRoot> {
    return this.#roots;
  }

  /**
   * Add a root, pending if its directory doesn't exist. It is crawled and
   * watched only if no existing root contains it.
   */
  add(root: string): Promise<void> {
    // The file system holds only real paths. Crawling a root through a
    // symlink would replace that symlink with a copy of its target.
    const absolutePath = this.#fileSystem.resolveSymlinks(path.resolve(root));
    const existing = this.#records.get(absolutePath);
    if (existing != null) {
      return existing.added;
    }
    const within = Array.from(this.#records.values()).find(
      r => relativePathWithin(r.absolutePath, absolutePath) != null,
    );
    const container = within?.container ?? within;
    const record: RootRecord = {
      absolutePath,
      rootRelativePath: this.#pathUtils.absoluteToNormal(absolutePath),
      dynamic: true,
      container,
      pending: false,
      mapped: false,
      poller: null,
      added: Promise.resolve(),
    };
    this.#records.set(absolutePath, record);
    // A root within an existing one has nothing of its own to crawl or watch,
    // and is ready when that root is.
    const ready = container != null ? container.added : this.#establish(record);
    record.added = ready.catch(error => {
      this.#release(record);
      this.#records.delete(absolutePath);
      this.#updateRoots();
      throw error;
    });
    this.#updateRoots();
    return record.added;
  }

  /**
   * Crawl and watch a root if its directory exists. Otherwise remove any files
   * held under it, and in watch mode check for the directory to appear.
   */
  async #establish(record: RootRecord): Promise<void> {
    const identity = await getDirectoryIdentity(record.absolutePath);
    if (identity != null) {
      let crawlError = null;
      try {
        await this.#crawlAndWatch(record);
      } catch (error) {
        crawlError = error;
      }
      // The directory may have been deleted or replaced since it was found,
      // which can fail the crawl or watch. Some backends watch a deleted
      // directory without error, but report nothing from it.
      if (identity === (await getDirectoryIdentity(record.absolutePath))) {
        if (crawlError != null) {
          throw crawlError;
        }
        this.#setPending(record, false);
        return;
      }
    }
    await this.#unwatchAndClear(record);
    this.#setPending(record, true);
    this.#poll(record, {reportExisting: true});
  }

  /**
   * Bring a pending root in line with its directory in the background.
   */
  #transition(record: RootRecord): void {
    this.#establish(record).catch((error: Error) => {
      if (this.#abortSignal.aborted) {
        return;
      }
      this.#console.error(
        `metro-file-map: Failed to update root ${record.absolutePath}:\n` +
          `  ${error.stack ?? error.message}\n`,
      );
      this.#release(record);
      // Wait for the directory to be replaced before trying again.
      this.#setPending(record, true);
      this.#poll(record, {reportExisting: false});
    });
  }

  #poll(
    record: RootRecord,
    {reportExisting}: Readonly<{reportExisting: boolean}>,
  ): void {
    if (!this.#watch || this.#abortSignal.aborted) {
      return;
    }
    record.poller = pollForDirectory(record.absolutePath, {
      interval: POLL_INTERVAL,
      onDirectory: () => {
        record.poller = null;
        this.#transition(record);
      },
      reportExisting,
    });
  }

  async #crawlAndWatch(record: RootRecord): Promise<void> {
    // Watch before crawling, so that a change made during the crawl is still
    // reported.
    await this.#watcher.watchRoot(record.absolutePath);
    await this.#changeQueue.applyDelta(
      () => this.#watcher.recrawl(record.rootRelativePath, this.#fileSystem),
      () => this.#setMapped(record, true),
    );
  }

  async #unwatchAndClear(record: RootRecord): Promise<void> {
    await this.#watcher.unwatchRoot(record.absolutePath);
    await this.#changeQueue.applyDelta(
      async () => {
        // Against an empty listing, every file under the root is removed.
        const {changedFiles, removedFiles} = this.#fileSystem.getDifference(
          new Map(),
          {subpath: record.rootRelativePath},
        );
        return {changedFiles, removedFiles};
      },
      // A pending root's absence is known, so paths under it are mapped too.
      () => this.#setMapped(record, true),
    );
  }

  /** Stop watching a root that failed, whose paths may or may not exist. */
  #release(record: RootRecord): void {
    void this.#watcher.unwatchRoot(record.absolutePath);
    this.#setMapped(record, false);
  }

  #setPending(record: RootRecord, pending: boolean): void {
    if (record.pending !== pending) {
      record.pending = pending;
      this.#updateRoots();
    }
  }

  #setMapped(record: RootRecord, mapped: boolean): void {
    if (record.mapped === mapped) {
      return;
    }
    record.mapped = mapped;
    this.#fileSystem.setRoots(
      Array.from(this.#records.values())
        .filter(r => r.mapped)
        .map(r => r.absolutePath),
    );
  }

  #updateRoots(): void {
    this.#roots = Array.from(this.#records.values(), record => ({
      absolutePath: record.absolutePath,
      rootRelativePath: record.rootRelativePath,
      dynamic: record.dynamic,
      status: (record.container ?? record).pending ? 'pending' : 'live',
    }));
  }
}
