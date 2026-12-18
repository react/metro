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

import type {FileMapRoot} from '../flow-types';
import type {Watcher} from '../Watcher';
import type {ChangeQueue} from './ChangeQueue';
import type TreeFS from './TreeFS';

import relativePathWithin from './relativePathWithin';
import {RootPathUtils} from './RootPathUtils';
import * as path from 'node:path';

type RootRecord = {
  readonly absolutePath: string,
  readonly rootRelativePath: string,
  readonly dynamic: boolean,
  // Whether the file system counts this root among its roots, once its files
  // have been applied. A root within another is mapped through it.
  mapped: boolean,
  // Settles once the root has been added.
  added: Promise<void>,
};

type FileMapRootsOptions = Readonly<{
  changeQueue: ChangeQueue,
  configuredRoots: ReadonlyArray<FileMapRoot>,
  fileSystem: TreeFS,
  rootDir: string,
  watcher: Watcher,
}>;

/**
 * The roots of a built file map: those it was configured with, whose files it
 * already holds, and any added since.
 */
export class FileMapRoots {
  readonly #changeQueue: ChangeQueue;
  readonly #fileSystem: TreeFS;
  readonly #pathUtils: RootPathUtils;
  // Every root, by resolved path: those configured, then those added, in the
  // order added.
  readonly #records: Map<string, RootRecord> = new Map();
  #roots: ReadonlyArray<FileMapRoot>;
  readonly #watcher: Watcher;

  constructor(options: FileMapRootsOptions) {
    this.#changeQueue = options.changeQueue;
    this.#fileSystem = options.fileSystem;
    this.#pathUtils = new RootPathUtils(options.rootDir);
    this.#roots = options.configuredRoots;
    this.#watcher = options.watcher;
    for (const {absolutePath, rootRelativePath} of options.configuredRoots) {
      this.#records.set(path.resolve(absolutePath), {
        absolutePath,
        rootRelativePath,
        dynamic: false,
        mapped: true,
        added: Promise.resolve(),
      });
    }
  }

  /** The same array is returned until the roots change. */
  getRoots(): ReadonlyArray<FileMapRoot> {
    return this.#roots;
  }

  /** Crawl and watch a root, unless an existing root contains it. */
  add(root: string): Promise<void> {
    // The file system holds only real paths. Crawling a root through a
    // symlink would replace that symlink with a copy of its target.
    const absolutePath = this.#fileSystem.resolveSymlinks(path.resolve(root));
    const existing = this.#records.get(absolutePath);
    if (existing != null) {
      return existing.added;
    }
    const container = Array.from(this.#records.values()).find(
      r => relativePathWithin(r.absolutePath, absolutePath) != null,
    );
    const record: RootRecord = {
      absolutePath,
      rootRelativePath: this.#pathUtils.absoluteToNormal(absolutePath),
      dynamic: true,
      mapped: false,
      added: Promise.resolve(),
    };
    this.#records.set(absolutePath, record);
    // A root within an existing one has nothing of its own to crawl or watch,
    // and is ready when that root is.
    const ready =
      container != null ? container.added : this.#crawlAndWatch(record);
    record.added = ready.catch(error => {
      this.#setMapped(record, false);
      this.#records.delete(absolutePath);
      this.#updateRoots();
      throw error;
    });
    this.#updateRoots();
    return record.added;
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
    this.#roots = Array.from(
      this.#records.values(),
      ({absolutePath, dynamic, rootRelativePath}) => ({
        absolutePath,
        rootRelativePath,
        dynamic,
      }),
    );
  }
}
