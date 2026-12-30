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

import type {
  BuildParameters,
  ChangedFileMetadata,
  ChangeEvent,
  ChangeEventClock,
  CrawlResult,
  FileMetadata,
  MutableFileSystem,
  PerfLoggerFactory,
  RootPerfLogger,
  WatcherBackendChangeEvent,
  WatchmanClocks,
} from '../flow-types';

import H from '../constants';
import {FileSystemChangeAggregator} from './FileSystemChangeAggregator';
import normalizePathSeparatorsToPosix from './normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from './normalizePathSeparatorsToSystem';
import {RootPathUtils} from './RootPathUtils';
import invariant from 'invariant';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';

const CHANGE_INTERVAL = 30;

type InternalEnqueuedEvent = Readonly<
  | {
      clock: ?ChangeEventClock,
      relativeFilePath: string,
      metadata: FileMetadata,
      type: 'touch',
    }
  | {
      clock: ?ChangeEventClock,
      relativeFilePath: string,
      type: 'delete',
    },
>;

type ChangeQueueOptions = Readonly<{
  abortSignal: AbortSignal,
  // Apply a delta to the file system and plugins.
  applyFileDelta: (delta: CrawlResult) => Promise<
    Readonly<{
      changeAggregator: FileSystemChangeAggregator,
      pluginChanges: ReadonlyMap<string, unknown>,
    }>,
  >,
  buildParameters: Readonly<{...BuildParameters, ...}>,
  // Updated as changes are applied.
  clocks: WatchmanClocks,
  fileSystem: MutableFileSystem,
  onChange: (event: ChangeEvent) => void,
  // Called when a watcher event can't be applied.
  onError: (error: Error, change: WatcherBackendChangeEvent) => void,
  perfLoggerFactory: ?PerfLoggerFactory,
  // Fill in the metadata of an added or modified file.
  processFile: (normalPath: string, metadata: FileMetadata) => Promise<void>,
  recrawl: (subpath: string) => Promise<CrawlResult>,
  updatePlugins: (
    changeAggregator: FileSystemChangeAggregator,
  ) => ReadonlyMap<string, unknown>,
}>;

/**
 * Applies changes to a built file system one at a time, in the order they
 * arrive, and reports the net effect. Changes are either watcher events, which
 * are batched over a short interval, or whole deltas, e.g. from a crawl.
 */
export class ChangeQueue {
  readonly #additionalBasenames: ReadonlySet<string>;
  readonly #additionalFiles: ReadonlySet<string>;
  #changeID: number = 0;
  // Relative watch roots, as in `clocks`.
  readonly #droppedClocks: Set<string> = new Set();
  // Watcher events waiting on the change interval.
  #nextEmit: ?{
    events: Array<InternalEnqueuedEvent>,
    firstEventTimestamp: number,
    firstEnqueuedTimestamp: number,
    // The last of `events` for each path.
    latestEvents: Map<string, InternalEnqueuedEvent>,
  } = null;
  readonly #options: ChangeQueueOptions;
  readonly #pathUtils: RootPathUtils;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: ChangeQueueOptions) {
    const {additionalBasenames, additionalFiles, rootDir} =
      options.buildParameters;
    this.#additionalBasenames = new Set(additionalBasenames);
    this.#additionalFiles = new Set(additionalFiles);
    this.#options = options;
    this.#pathUtils = new RootPathUtils(rootDir);
  }

  /** Apply watcher events on an interval, until aborted. */
  start(): void {
    const interval = setInterval(() => this.#flush(), CHANGE_INTERVAL);
    this.#options.abortSignal.addEventListener('abort', () =>
      clearInterval(interval),
    );
  }

  /** Add a watcher event, if it is for a file that the map includes. */
  addWatcherEvent(change: WatcherBackendChangeEvent): void {
    const absoluteFilePath = path.join(
      change.root,
      normalizePathSeparatorsToSystem(change.relativePath),
    );
    if (!this.#isIncluded(change, absoluteFilePath)) {
      return;
    }
    const relativeFilePath = this.#pathUtils.absoluteToNormal(absoluteFilePath);
    const eventTimestamp = performance.timeOrigin + performance.now();

    if (change.event === 'recrawl' && change.clock != null) {
      this.#dropClock(change.clock);
    }
    const applied =
      change.event === 'recrawl'
        ? this.applyDelta(() => this.#options.recrawl(relativeFilePath))
        : this.#runInOrder(() =>
            this.#processWatcherEvent(change, relativeFilePath, eventTimestamp),
          );
    applied.catch((error: Error) => {
      if (!this.#options.abortSignal.aborted) {
        this.#options.onError(error, change);
      }
    });
  }

  /**
   * Apply a delta, computed by `getDelta` against a file system that all
   * earlier changes have been applied to. `onApplied`, if given, is called
   * before any change is reported.
   */
  applyDelta(
    getDelta: () => Promise<CrawlResult>,
    onApplied?: () => void,
  ): Promise<void> {
    return this.#runInOrder(async () => {
      const {abortSignal, applyFileDelta} = this.#options;
      // The file map may have ended while this waited, or while computing or
      // applying the delta.
      abortSignal.throwIfAborted();
      this.#flush();
      const delta = await getDelta();
      abortSignal.throwIfAborted();
      const {changeAggregator, pluginChanges} = await applyFileDelta(delta);
      abortSignal.throwIfAborted();
      onApplied?.();
      if (changeAggregator.getSize() > 0) {
        this.#emitChange(changeAggregator, pluginChanges);
      }
    });
  }

  #runInOrder(apply: () => Promise<void>): Promise<void> {
    const applied = this.#queue.then(apply);
    this.#queue = applied.catch(() => {});
    return applied;
  }

  #isIncluded(
    change: WatcherBackendChangeEvent,
    absoluteFilePath: string,
  ): boolean {
    const {enableSymlinks, extensions, ignorePattern} =
      this.#options.buildParameters;
    const {relativePath} = change;

    // Recrawl events bypass normal filtering - they trigger a full subdirectory scan
    if (
      change.event !== 'recrawl' &&
      change.metadata &&
      // Ignore all directory events
      (change.metadata.type === 'd' ||
        // Ignore regular files the map does not include
        (change.metadata.type === 'f' &&
          !extensions.some(ext => relativePath.endsWith(ext)) &&
          !this.#additionalBasenames.has(path.basename(relativePath)) &&
          !this.#additionalFiles.has(absoluteFilePath)) ||
        // Don't emit events relating to symlinks if enableSymlinks: false
        (!enableSymlinks && change.metadata.type === 'l'))
    ) {
      return false;
    }

    // Ignore files (including symlinks) whose path matches ignorePattern
    // (we don't ignore node_modules in watch mode)
    return !ignorePattern.test(absoluteFilePath);
  }

  /**
   * Add an event to the next batch, after processing the file it's for.
   */
  async #processWatcherEvent(
    change: WatcherBackendChangeEvent,
    relativeFilePath: string,
    eventTimestamp: number,
  ): Promise<void> {
    const enqueueEvent = (event: InternalEnqueuedEvent) => {
      this.#nextEmit ??= {
        events: [],
        firstEnqueuedTimestamp: performance.timeOrigin + performance.now(),
        firstEventTimestamp: eventTimestamp,
        latestEvents: new Map(),
      };
      const {events, latestEvents} = this.#nextEmit;
      events.push(event);
      latestEvents.set(event.relativeFilePath, event);
    };

    // Ignore an event that repeats the last one for the same file. An earlier
    // match may have been undone since, e.g. by a deletion.
    const latestEvent = this.#nextEmit?.latestEvents.get(relativeFilePath);
    if (
      latestEvent != null &&
      latestEvent.type === change.event &&
      (latestEvent.type === 'delete' ||
        (latestEvent.metadata[H.MTIME] != null &&
          latestEvent.metadata[H.MTIME] === change.metadata?.modifiedTime))
    ) {
      return;
    }

    // If the file was added or modified,
    // parse it and update the file map.
    if (change.event === 'touch') {
      invariant(
        change.metadata.size != null,
        'since the file exists or changed, it should have known size',
      );
      const fileMetadata: FileMetadata = [
        change.metadata.modifiedTime,
        change.metadata.size,
        0,
        null,
        change.metadata.type === 'l' ? 1 : 0,
      ];

      try {
        await this.#options.processFile(relativeFilePath, fileMetadata);
        enqueueEvent({
          clock: change.clock,
          relativeFilePath,
          metadata: fileMetadata,
          type: change.event,
        });
      } catch (e) {
        if (!['ENOENT', 'EACCES'].includes(e.code)) {
          throw e;
        }
        // Treat a file we can't read as missing, as at startup. A
        // missing (ENOENT) file will also be reported deleted by the
        // watcher, but an unreadable (EACCES) one will not, and keeping
        // its existing entry would leave stale metadata (e.g. its old
        // SHA-1) in the map. Removing a file the map doesn't have is a
        // no-op.
        enqueueEvent({
          clock: change.clock,
          relativeFilePath,
          type: 'delete',
        });
      }
    } else if (change.event === 'delete') {
      enqueueEvent({
        clock: change.clock,
        relativeFilePath,
        type: 'delete',
      });
    } else {
      throw new Error(
        `metro-file-map: Unrecognized event type from watcher: ${change.event}`,
      );
    }
  }

  /** Apply and report the watcher events waiting on the change interval. */
  #flush(): void {
    if (this.#nextEmit == null) {
      // Nothing to emit
      return;
    }
    const {fileSystem, perfLoggerFactory, updatePlugins} = this.#options;
    const {events, firstEventTimestamp, firstEnqueuedTimestamp} =
      this.#nextEmit;

    const changeAggregator = new FileSystemChangeAggregator();

    // Process a sequence of events. Note that preserving ordering is
    // important here - a file may be both removed and added in the same
    // batch.
    // `changeAggregator` flattens this over time into the net change from
    // this sequence.
    for (const event of events) {
      const {relativeFilePath, clock} = event;
      if (event.type === 'delete') {
        fileSystem.remove(relativeFilePath, changeAggregator);
      } else {
        fileSystem.addOrModify(
          relativeFilePath,
          event.metadata,
          changeAggregator,
        );
      }
      this.#updateClock(clock);
    }

    const changeSize = changeAggregator.getSize();

    if (changeSize === 0) {
      // We had events, but they've exactly cancelled each other out, reset
      // so that timers are correct for the next change.
      this.#nextEmit = null;
      return;
    }

    const pluginChanges = updatePlugins(changeAggregator);

    const hmrPerfLogger = perfLoggerFactory?.('HMR', {
      key: this.#getNextChangeID(),
    });
    if (hmrPerfLogger != null) {
      hmrPerfLogger.start({timestamp: firstEventTimestamp});
      hmrPerfLogger.point('waitingForChangeInterval_start', {
        timestamp: firstEnqueuedTimestamp,
      });
      hmrPerfLogger.point('waitingForChangeInterval_end');
      hmrPerfLogger.annotate({int: {changeSize}});
      hmrPerfLogger.point('fileChange_start');
    }
    this.#emitChange(changeAggregator, pluginChanges, hmrPerfLogger);
    this.#nextEmit = null;
  }

  #emitChange(
    changeAggregator: FileSystemChangeAggregator,
    pluginChanges: ReadonlyMap<string, unknown>,
    logger?: ?RootPerfLogger,
  ): void {
    this.#options.onChange({
      changes: changeAggregator.getMappedView(toPublicMetadata),
      logger,
      pluginChanges,
      rootDir: this.#options.buildParameters.rootDir,
    });
  }

  #getNextChangeID(): number {
    if (this.#changeID >= Number.MAX_SAFE_INTEGER) {
      this.#changeID = 0;
    }
    return ++this.#changeID;
  }

  #updateClock(newClock: ?ChangeEventClock): void {
    if (newClock == null) {
      return;
    }
    const watchRoot = this.#getRelativeWatchRoot(newClock);
    if (!this.#droppedClocks.has(watchRoot)) {
      this.#options.clocks.set(watchRoot, newClock[1]);
    }
  }

  // Once Watchman can't say what changed since the last clock, a later one only
  // covers what the file system holds when every root under the watch root has
  // been recrawled. Have the next start list every file instead.
  #dropClock(clock: ChangeEventClock): void {
    const watchRoot = this.#getRelativeWatchRoot(clock);
    this.#droppedClocks.add(watchRoot);
    this.#options.clocks.delete(watchRoot);
  }

  #getRelativeWatchRoot([absoluteWatchRoot]: ChangeEventClock): string {
    return normalizePathSeparatorsToPosix(
      this.#pathUtils.absoluteToNormal(absoluteWatchRoot),
    );
  }
}

const toPublicMetadata = (
  metadata: Readonly<FileMetadata>,
): ChangedFileMetadata => ({
  isSymlink: metadata[H.SYMLINK] !== 0,
  modifiedTime: metadata[H.MTIME] ?? null,
});
