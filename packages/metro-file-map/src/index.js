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
  BuildResult,
  CacheData,
  CacheManager,
  CacheManagerFactory,
  CacheManagerFactoryOptions,
  CanonicalPath,
  ChangedFileMetadata,
  ChangeEvent,
  ChangeEventClock,
  ChangeEventMetadata,
  Console,
  Crawler,
  CrawlerFactory,
  CrawlerOptions,
  CrawlResult,
  FileData,
  FileMapPlugin,
  FileMapPluginWorker,
  FileMapRoot,
  FileMetadata,
  FileSystem,
  HasteMapData,
  HasteMapItem,
  HType,
  InputFileMapPlugin,
  MutableFileSystem,
  Path,
  PerfLogger,
  PerfLoggerFactory,
  ProcessFileFunction,
  WatcherBackendChangeEvent,
  WatchmanClocks,
} from './flow-types';
import type {DirectoryPoller} from './lib/pollForDirectory';

import {DiskCacheManager} from './cache/DiskCacheManager';
import H from './constants';
import checkWatchmanCapabilities from './lib/checkWatchmanCapabilities';
import {getDirectoryIdentity, isSameDirectory} from './lib/directoryIdentity';
import {FileProcessor} from './lib/FileProcessor';
import {FileSystemChangeAggregator} from './lib/FileSystemChangeAggregator';
import normalizePathSeparatorsToPosix from './lib/normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from './lib/normalizePathSeparatorsToSystem';
import pollForDirectory from './lib/pollForDirectory';
import relativePathWithin from './lib/relativePathWithin';
import {ResourceLimitError} from './lib/resourceLimits';
import {RootPathUtils} from './lib/RootPathUtils';
import TreeFS from './lib/TreeFS';
import {Watcher, WatchError} from './Watcher';
import debugModule from 'debug';
import invariant from 'invariant';
import EventEmitter from 'node:events';
import {promises as fsPromises} from 'node:fs';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';

const debug = debugModule('Metro:FileMap');

export type {
  BuildParameters,
  BuildResult,
  CacheData,
  ChangeEventMetadata,
  FileData,
  FileMap,
  FileSystem,
  HasteMapData,
  HasteMapItem,
  InputFileMapPlugin,
};

export type InputOptions = Readonly<{
  /**
   * Basenames of regular files to include regardless of extension, such as
   * `BUCK`.
   */
  additionalBasenames?: ReadonlyArray<string>,
  /**
   * Absolute paths of regular files to include whatever their extension, for
   * inputs that an extension can't name without matching other files. Each
   * must be spelled as a root is (with the same case, and through the same
   * symlinks), and must not pass through a symlink below that root. Files
   * outside every root are not crawled or watched.
   */
  additionalFiles?: ReadonlyArray<string>,
  computeSha1?: ?boolean,
  enableSymlinks?: ?boolean,
  extensions: ReadonlyArray<string>,
  ignorePattern?: ?RegExp,
  plugins?: ReadonlyArray<InputFileMapPlugin>,
  retainAllFiles: boolean,
  rootDir: string,
  roots: ReadonlyArray<string>,

  cacheManagerFactory?: ?CacheManagerFactory,
  console?: Console,
  /**
   * Replaces the built-in Watchman/node crawlers. Watch mode, if enabled, still
   * uses the built-in watcher backends.
   */
  crawlerFactory?: ?CrawlerFactory,
  healthCheck: HealthCheckOptions,
  maxFilesPerWorker?: ?number,
  maxWorkers: number,
  perfLoggerFactory?: ?PerfLoggerFactory,
  resetCache?: ?boolean,
  useWatchman?: ?boolean,
  watch?: ?boolean,
  watchmanDeferStates?: ReadonlyArray<string>,
}>;

type HealthCheckOptions = Readonly<{
  enabled: boolean,
  interval: number,
  timeout: number,
  filePrefix: string,
}>;

type InternalOptions = Readonly<{
  ...BuildParameters,
  healthCheck: HealthCheckOptions,
  perfLoggerFactory: ?PerfLoggerFactory,
  resetCache: ?boolean,
  useWatchman: boolean,
  watch: boolean,
  watchmanDeferStates: ReadonlyArray<string>,
}>;

type IndexedPlugin = Readonly<{
  // $FlowFixMe[unclear-type] Plugin types cannot be known statically
  plugin: FileMapPlugin<any, any, unknown>,
  dataIdx: ?number,
}>;
type RootRecord = {
  readonly absolutePath: string,
  readonly dynamic: boolean,
  // The root containing this one, if it was within another root when added,
  // or was pending within a root that went live. A contained root has no watch
  // of its own, and the status of the root containing it.
  container: ?RootRecord,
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
  // The latest of the root's changes between live and pending, which run one
  // at a time.
  transition: Promise<void>,
};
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

export {DiskCacheManager} from './cache/DiskCacheManager';
export {NoopCacheManager} from './cache/NoopCacheManager';
export {default as DependencyPlugin} from './plugins/DependencyPlugin';
export {default as FileDataPlugin} from './plugins/FileDataPlugin';
export type {FileDataPluginOptions} from './plugins/FileDataPlugin';
export type {DependencyPluginOptions} from './plugins/DependencyPlugin';
export {DuplicateHasteCandidatesError} from './plugins/haste/DuplicateHasteCandidatesError';
export {HasteConflictsError} from './plugins/haste/HasteConflictsError';
export {default as getPluginChanges} from './lib/getPluginChanges';
export {default as HastePlugin} from './plugins/HastePlugin';
export type {HasteChanges} from './plugins/HastePlugin';

export type {HasteMap} from './flow-types';
export type {HealthCheckResult} from './Watcher';
export {WatchError} from './Watcher';
export type {
  CacheManager,
  CacheManagerFactory,
  CacheManagerFactoryOptions,
  CacheManagerWriteOptions,
  ChangeEvent,
  Crawler,
  CrawlerFactory,
  CrawlerFactoryOptions,
  CrawlerOptions,
  CrawlResult,
  DependencyExtractor,
  FileDataResult,
  FileMapRoot,
  WatcherStatus,
} from './flow-types';

// This should be bumped whenever a code change to `metro-file-map` itself
// would cause a change to the cache data structure and/or content (for a given
// filesystem state and build parameters).
const CACHE_BREAKER = '16';

const CHANGE_INTERVAL = 30;

// How often to check whether a pending root's directory has appeared.
const ROOT_POLL_INTERVAL = 250;

const NODE_MODULES = path.sep + 'node_modules' + path.sep;
const VCS_DIRECTORIES = /[/\\]\.(git|hg)[/\\]/.source;
const WATCHMAN_REQUIRED_CAPABILITIES = [
  'field-content.sha1hex',
  'relative_root',
  'suffix-set',
  'wildmatch',
];

/**
 * FileMap includes a JavaScript implementation of Facebook's haste module system.
 *
 * This implementation is inspired by https://github.com/facebook/node-haste
 * and was built with for high-performance in large code repositories with
 * hundreds of thousands of files. This implementation is scalable and provides
 * predictable performance.
 *
 * Because the file map creation and synchronization is critical to startup
 * performance and most tasks are blocked by I/O this class makes heavy use of
 * synchronous operations. It uses worker processes for parallelizing file
 * access and metadata extraction.
 *
 * The data structures created by `metro-file-map` can be used directly from the
 * cache without further processing. The metadata objects in the `files` and
 * `map` objects contain cross-references: a metadata object from one can look
 * up the corresponding metadata object in the other map. Note that in most
 * projects, the number of files will be greater than the number of haste
 * modules one module can refer to many files based on platform extensions.
 *
 * type CacheData = {
 *   clocks: WatchmanClocks,
 *   files: {[filepath: string]: FileMetadata},
 *   map: {[id: string]: HasteMapItem},
 *   mocks: {[id: string]: string},
 * }
 *
 * // Watchman clocks are used for query synchronization and file system deltas.
 * type WatchmanClocks = {[filepath: string]: string};
 *
 * type FileMetadata = {
 *   id: ?string, // used to look up module metadata objects in `map`.
 *   mtime: number, // check for outdated files.
 *   size: number, // size of the file in bytes.
 *   visited: boolean, // whether the file has been parsed or not.
 *   dependencies: Array<string>, // all relative dependencies of this file.
 *   sha1: ?string, // SHA-1 of the file, if requested via options.
 *   symlink: ?(1 | 0 | string), // Truthy if symlink, string is the target,
 *                               // lexically resolved to a normal POSIX path
 * };
 *
 * // Modules can be targeted to a specific platform based on the file name.
 * // Example: platform.ios.js and Platform.android.js will both map to the same
 * // `Platform` module. The platform should be specified during resolution.
 * type HasteMapItem = {[platform: string]: ModuleMetadata};
 *
 * //
 * type ModuleMetadata = {
 *   path: string, // the path to look up the file object in `files`.
 *   type: string, // the module type (either `package` or `module`).
 * };
 *
 * Note that the data structures described above are conceptual only. The actual
 * implementation uses arrays and constant keys for metadata storage. Instead of
 * `{id: 'flatMap', mtime: 3421, size: 42, visited: true, dependencies: []}` the real
 * representation is similar to `['flatMap', 3421, 42, 1, []]` to save storage space
 * and reduce parse and write time of a big JSON blob.
 *
 * The FileMap is created as follows:
 *  1. read data from the cache or create an empty structure.
 *
 *  2. crawl the file system.
 *     * empty cache: crawl the entire file system.
 *     * cache available:
 *       * if watchman is available: get file system delta changes.
 *       * if watchman is unavailable: crawl the entire file system.
 *     * build metadata objects for every file. This builds the `files` part of
 *       the `FileMap`.
 *
 *  3. visit and extract metadata from changed files, including sha1,
 *     depedendencies, and any plugins.
 *     * this is done in parallel over worker processes to improve performance.
 *     * the worst case is to visit all files.
 *     * the best case is no file system access and retrieving all data from
 *       the cache.
 *     * the average case is a small number of changed files.
 *
 *  4. serialize the new `FileMap` in a cache file.
 *
 */
export default class FileMap extends EventEmitter {
  #buildPromise: ?Promise<BuildResult>;
  readonly #cacheManager: CacheManager;
  #canUseWatchmanPromise: Promise<boolean>;
  #changeID: number;
  // Serializes changes to the built file system: watcher events and roots
  // added by `addRoot`.
  #changeQueue: Promise<null | void> = Promise.resolve();
  #changeInterval: ?ReturnType<typeof setInterval>;
  readonly #console: Console;
  readonly #crawlerAbortController: AbortController;
  readonly #fileProcessor: FileProcessor;
  #healthCheckInterval: ?ReturnType<typeof setInterval>;
  readonly #options: InternalOptions;
  #roots: ReadonlyArray<FileMapRoot>;
  readonly #pathUtils: RootPathUtils;
  readonly #crawler: ?Crawler;
  // Every root: those given in `roots`, then those added by `addRoot` in the
  // order added.
  readonly #rootRecords: Map<string, RootRecord> = new Map();
  #fileSystem: ?TreeFS;
  // Applies and emits watcher events waiting on the change interval. Set in
  // watch mode.
  #flushPendingChanges: ?() => void;
  readonly #plugins: ReadonlyArray<IndexedPlugin>;
  readonly #startupPerfLogger: ?PerfLogger;
  #watcher: ?Watcher;

  static create(options: InputOptions): FileMap {
    return new FileMap(options);
  }

  constructor(options: InputOptions) {
    super();

    if (options.perfLoggerFactory) {
      this.#startupPerfLogger =
        options.perfLoggerFactory?.('START_UP').subSpan('fileMap') ?? null;
      this.#startupPerfLogger?.point('constructor_start');
    }

    // Add VCS_DIRECTORIES to provided ignorePattern
    let ignorePattern;
    if (options.ignorePattern) {
      const inputIgnorePattern = options.ignorePattern;
      if (inputIgnorePattern instanceof RegExp) {
        ignorePattern = new RegExp(
          inputIgnorePattern.source.concat('|' + VCS_DIRECTORIES),
          inputIgnorePattern.flags,
        );
      } else {
        throw new Error(
          'metro-file-map: the `ignorePattern` option must be a RegExp',
        );
      }
    } else {
      ignorePattern = new RegExp(VCS_DIRECTORIES);
    }

    this.#console = options.console || global.console;

    let dataSlot: number = H.PLUGINDATA;

    const indexedPlugins: Array<IndexedPlugin> = [];
    const pluginWorkers: Array<FileMapPluginWorker> = [];
    const pluginDataIndices = new Map<string, number>();
    const plugins = options.plugins ?? [];
    const pluginNames = new Set<string>();
    for (const plugin of plugins) {
      // Slots, persisted state and change summaries are all keyed by name
      invariant(
        !pluginNames.has(plugin.name),
        'metro-file-map: Duplicate plugin name: %s',
        plugin.name,
      );
      pluginNames.add(plugin.name);
      const maybeWorker = plugin.getWorker();
      const dataIdx = maybeWorker != null ? dataSlot++ : null;
      indexedPlugins.push({plugin, dataIdx});
      if (dataIdx != null) {
        pluginDataIndices.set(plugin.name, dataIdx);
      }
      if (maybeWorker != null) {
        pluginWorkers.push(maybeWorker);
      }
    }
    this.#plugins = indexedPlugins;

    const buildParameters: BuildParameters = {
      additionalBasenames: Array.from(
        new Set(options.additionalBasenames),
      ).sort(),
      additionalFiles: Array.from(
        new Set(
          (options.additionalFiles ?? []).map(filePath =>
            path.resolve(filePath),
          ),
        ),
      ),
      cacheBreaker: CACHE_BREAKER,
      computeSha1: options.computeSha1 || false,
      enableSymlinks: options.enableSymlinks || false,
      extensions: options.extensions,
      ignorePattern,
      plugins,
      retainAllFiles: options.retainAllFiles,
      rootDir: options.rootDir,
      roots: Array.from(new Set(options.roots)),
    };

    this.#options = {
      ...buildParameters,
      healthCheck: options.healthCheck,
      perfLoggerFactory: options.perfLoggerFactory,
      resetCache: options.resetCache,
      useWatchman: options.useWatchman == null ? true : options.useWatchman,
      watch: !!options.watch,
      watchmanDeferStates: options.watchmanDeferStates ?? [],
    };

    this.#crawler = options.crawlerFactory
      ? options.crawlerFactory.call(null, {buildParameters, pluginDataIndices})
      : null;

    const cacheFactoryOptions: CacheManagerFactoryOptions = {
      buildParameters,
    };
    this.#cacheManager = options.cacheManagerFactory
      ? options.cacheManagerFactory.call(null, cacheFactoryOptions)
      : new DiskCacheManager(cacheFactoryOptions, {});

    this.#fileProcessor = new FileProcessor({
      maxFilesPerWorker: options.maxFilesPerWorker,
      maxWorkers: options.maxWorkers,
      perfLogger: this.#startupPerfLogger,
      pluginWorkers,
      rootDir: options.rootDir,
    });

    this.#buildPromise = null;
    this.#pathUtils = new RootPathUtils(options.rootDir);
    for (const absolutePath of this.#options.roots) {
      this.#rootRecords.set(absolutePath, {
        absolutePath,
        dynamic: false,
        container: null,
        pending: false,
        mapped: true,
        poller: null,
        added: Promise.resolve(),
        transition: Promise.resolve(),
      });
    }
    this.#updateRoots();
    this.#startupPerfLogger?.point('constructor_end');
    this.#crawlerAbortController = new AbortController();
    this.#changeID = 0;
  }

  build(): Promise<BuildResult> {
    this.#startupPerfLogger?.point('build_start');
    if (!this.#buildPromise) {
      this.#buildPromise = (async () => {
        // Creating and preparing the watcher doesn't depend on the cache, so
        // it runs while the cache is read.
        const [initialData] = await Promise.all([
          this.#options.resetCache !== true ? this.read() : null,
          this.#createWatcher().then(watcher => watcher.prepareCrawl()),
        ]);
        if (!initialData) {
          debug('Not using a cache');
        } else {
          debug('Cache loaded (%d clock(s))', initialData.clocks.size);
        }

        const rootDir = this.#options.rootDir;
        this.#startupPerfLogger?.point('constructFileSystem_start');
        const processFile: ProcessFileFunction = (
          normalPath,
          metadata,
          opts,
        ) => {
          const result = this.#fileProcessor.processRegularFile(
            normalPath,
            metadata,
            {
              computeSha1: opts.computeSha1,
              maybeReturnContent: true,
            },
          );
          debug('Lazily processed file: %s', normalPath);
          // Emit an event to inform caches that there is new data to save.
          this.emit('metadata');
          return result?.content;
        };
        const fileSystem =
          initialData != null
            ? TreeFS.fromDeserializedSnapshot({
                // Typed `mixed` because we've read this from an external
                // source. It'd be too expensive to validate at runtime, so
                // trust our cache manager that this is correct.
                // $FlowFixMe[incompatible-type]
                fileSystemData: initialData.fileSystemData,
                processFile,
                rootDir,
              })
            : new TreeFS({processFile, rootDir});
        fileSystem.setRoots(this.#options.roots);
        this.#startupPerfLogger?.point('constructFileSystem_end');

        const plugins = this.#plugins;

        // Initialize plugins from cached file system and plugin state while
        // crawling to build a diff of current state vs cached. `fileSystem`
        // is not mutated during either operation.
        const [fileDelta] = await Promise.all([
          this.#buildFileDelta({
            clocks: initialData?.clocks ?? new Map(),
            fileSystem,
          }),
          Promise.all(
            plugins.map(({plugin, dataIdx}) => {
              const isLazy = plugin.getWorker()?.lazy === true;
              return plugin.initialize({
                files: {
                  lookup: mixedPath => {
                    const result = fileSystem.lookup(mixedPath);
                    return result.exists
                      ? {exists: true, type: result.type}
                      : {exists: false};
                  },
                  fileIterator: opts =>
                    mapIterable(
                      fileSystem.metadataIterator(opts),
                      ({baseName, canonicalPath, metadata}) => ({
                        baseName,
                        canonicalPath,
                        pluginData: dataIdx != null ? metadata[dataIdx] : null,
                      }),
                    ),
                },
                pluginState: initialData?.plugins.get(plugin.name),
                getOrComputeFileData: (mixedPath, observations) => {
                  invariant(
                    dataIdx != null,
                    'metro-file-map: Plugin "%s" has no worker to process files with',
                    plugin.name,
                  );
                  const result = fileSystem.lookup(mixedPath, observations);
                  if (!result.exists) {
                    return {exists: false};
                  }
                  if (result.type === 'd') {
                    return {exists: true, type: 'd'};
                  }
                  // Plugin data is derived from what the file holds, so it
                  // changes when the file is modified.
                  observations?.content.add(result.canonicalPath);
                  let data = result.metadata[dataIdx];
                  // `undefined` means no worker has run on this file.
                  // eslint-disable-next-line lint/strictly-null
                  if (data === undefined) {
                    if (isLazy) {
                      data = this.#fileProcessor.processFileForPlugin(
                        result.realPath,
                        result.metadata,
                        dataIdx - H.PLUGINDATA,
                      );
                      debug(
                        'Lazily processed file for %s: %s',
                        plugin.name,
                        mixedPath,
                      );
                      // Inform caches that there is new data to save.
                      this.emit('metadata');
                    } else {
                      data = null;
                    }
                  }
                  return {
                    exists: true,
                    type: 'f',
                    realPath: result.realPath,
                    data,
                  };
                },
              });
            }),
          ),
        ]);

        // The cache key does not include roots added by `addRoot`, so the
        // cache may hold files from an earlier instance's added roots. Drop
        // them, including from plugins. Watchman lists a symlinked root's
        // files under its real path. A custom crawler's files may not be on
        // disk.
        if (initialData != null) {
          const realRoots =
            this.#crawler == null
              ? await Promise.all(
                  this.#options.roots.map(root =>
                    fsPromises.realpath(root).catch(() => root),
                  ),
                )
              : [];
          for (const canonicalPath of fileSystem.pathsOutsideRoots([
            ...this.#options.roots,
            ...realRoots,
          ])) {
            fileDelta.removedFiles.add(canonicalPath);
          }
        }

        // Update `fileSystem` and plugins based on the file delta.
        // The initial build emits nothing, so plugin summaries are unused
        const {changeAggregator: actualChanges} = await this.#applyFileDelta(
          fileSystem,
          plugins,
          fileDelta,
        );

        const changeSize = actualChanges.getSize();

        // Validate plugins before persisting them.
        plugins.forEach(({plugin}) => plugin.assertValid());

        const watchmanClocks = new Map(fileDelta.clocks ?? []);
        await this.#takeSnapshotAndPersist(
          fileSystem,
          watchmanClocks,
          plugins,
          changeSize > 0,
        );
        debug('Finished mapping files (%d changes).', changeSize);

        await this.#watch(fileSystem, watchmanClocks, plugins);
        this.#fileSystem = fileSystem;
        return {fileSystem};
      })();
    }
    return this.#buildPromise.then(result => {
      this.#startupPerfLogger?.point('build_end');
      return result;
    });
  }

  /**
   * The directories whose files this file map holds: the `roots` it was
   * constructed with, followed by any added with `addRoot`, in the order they
   * were added. The same array is returned until the roots or their statuses
   * change.
   */
  getRoots(): ReadonlyArray<FileMapRoot> {
    return this.#roots;
  }

  #updateRoots(): void {
    this.#roots = Array.from(this.#rootRecords.values(), record => {
      let owner = record;
      while (owner.container != null) {
        owner = owner.container;
      }
      return {
        absolutePath: record.absolutePath,
        rootRelativePath: this.#pathUtils.absoluteToNormal(record.absolutePath),
        dynamic: record.dynamic,
        status: owner.pending ? 'pending' : 'live',
      };
    });
  }

  /**
   * Add a directory to the file map after `build()`, crawling it and (in
   * watch mode) watching it for the lifetime of this instance. Resolves once
   * its files are available, after a 'change' event for any that are new.
   *
   * The directory need not exist. Once it is found missing, the root is
   * 'pending' (see `getRoots()`), and in watch mode is checked periodically,
   * then crawled and watched once it appears. In watch mode, when the watch of
   * a root other than `rootDir` is lost, including one given in `roots`,
   * because its directory is deleted or replaced, the root is crawled again if
   * its directory exists, and otherwise becomes pending after a 'change' event
   * removing its files.
   *
   * A root reached through a symlink in the file map is added at the
   * symlink's target. A path through any other symlink should be given as its
   * real path.
   *
   * Added roots are not persisted: a later instance reading this one's cache
   * starts with only its own `roots`.
   */
  addRoot(root: string): Promise<void> {
    const buildPromise = this.#buildPromise;
    invariant(
      buildPromise != null,
      'metro-file-map: addRoot() must be called after build()',
    );
    const fileSystem = this.#fileSystem;
    if (fileSystem == null) {
      // Symlinks are resolved against the built file system.
      return buildPromise.then(() => this.addRoot(root));
    }
    // The file system holds only real paths. Crawling a root through a
    // symlink would replace that symlink with a copy of its target.
    const absoluteRoot = fileSystem.resolveSymlinks(path.resolve(root));
    let container: ?RootRecord = null;
    for (const existing of this.#rootRecords.values()) {
      if (path.resolve(existing.absolutePath) === absoluteRoot) {
        return existing.added;
      }
      if (
        container == null &&
        relativePathWithin(existing.absolutePath, absoluteRoot) != null
      ) {
        container = existing;
      }
    }
    const record: RootRecord = {
      absolutePath: absoluteRoot,
      dynamic: true,
      container,
      pending: false,
      mapped: false,
      poller: null,
      added: Promise.resolve(),
      transition: Promise.resolve(),
    };
    this.#rootRecords.set(absoluteRoot, record);
    // A root within an existing one has nothing of its own to crawl or watch,
    // and is ready when that root is.
    const ready =
      container != null ? container.added : this.#establishRoot(record);
    record.added = ready.then(
      () => {},
      error => {
        this.#rootRecords.delete(absoluteRoot);
        this.#updateRoots();
        this.#updateMappedRoots();
        throw error;
      },
    );
    record.transition = record.added.catch(() => {});
    this.#updateRoots();
    return record.added;
  }

  /**
   * Crawl and watch a root if its directory exists. Otherwise remove any files
   * held under it, and in watch mode check for the directory to appear.
   */
  async #establishRoot(record: RootRecord): Promise<void> {
    const identity = await getDirectoryIdentity(record.absolutePath);
    if (identity != null) {
      let crawlError = null;
      try {
        await this.#crawlAndWatchRoot(record);
      } catch (error) {
        crawlError = error;
      }
      // The directory may have been deleted or replaced since it was found,
      // which can fail the crawl or watch. Some backends watch a deleted
      // directory without error, but report nothing from it.
      if (
        isSameDirectory(
          identity,
          await getDirectoryIdentity(record.absolutePath),
        )
      ) {
        if (crawlError != null) {
          throw crawlError;
        }
        this.#setPending(record, false);
        this.#adoptPendingRootsWithin(record);
        return;
      }
    }
    await this.#unwatchAndClearRoot(record);
    this.#setPending(record, true);
    this.#pollRoot(record, {reportExisting: true});
  }

  /**
   * Bring a root in line with its directory in the background, after any
   * change already under way. A root's watch may be lost during the build, or
   * while it is being established.
   */
  #transitionRoot(record: RootRecord): void {
    record.transition = record.transition
      .then(() => this.#buildPromise)
      .then(async () => {
        // A root now within a live root is that root's to watch.
        if (record.container == null) {
          await this.#establishRoot(record);
        }
      })
      .catch((error: Error) => {
        if (this.#crawlerAbortController.signal.aborted) {
          return;
        }
        this.#console.error(
          `metro-file-map: Failed to update root ${record.absolutePath}:\n` +
            `  ${error.stack ?? error.message}\n`,
        );
        // Paths under the root are no longer known to be missing. Wait for its
        // directory to be replaced before trying again.
        const watcher = this.#watcher;
        invariant(watcher != null, 'Expected build() to have set #watcher');
        void watcher.unwatchRoot(record.absolutePath);
        if (record.mapped) {
          record.mapped = false;
          this.#updateMappedRoots();
        }
        this.#setPending(record, true);
        this.#pollRoot(record, {reportExisting: false});
      });
  }

  #pollRoot(
    record: RootRecord,
    {reportExisting}: Readonly<{reportExisting: boolean}>,
  ): void {
    // A root lost again while it was pending is already polled.
    record.poller?.stop();
    record.poller = null;
    if (!this.#options.watch || this.#crawlerAbortController.signal.aborted) {
      return;
    }
    record.poller = pollForDirectory(record.absolutePath, {
      interval: ROOT_POLL_INTERVAL,
      onDirectory: () => {
        record.poller = null;
        this.#transitionRoot(record);
      },
      reportExisting,
    });
  }

  #setPending(record: RootRecord, pending: boolean): void {
    if (record.pending !== pending) {
      record.pending = pending;
      this.#updateRoots();
    }
  }

  /**
   * Pending roots within a root that has gone live are now that root's, and
   * need no polling of their own.
   */
  #adoptPendingRootsWithin(liveRecord: RootRecord): void {
    let adopted = false;
    for (const record of this.#rootRecords.values()) {
      if (
        record.container == null &&
        record.pending &&
        relativePathWithin(liveRecord.absolutePath, record.absolutePath) != null
      ) {
        record.poller?.stop();
        record.poller = null;
        record.container = liveRecord;
        adopted = true;
      }
    }
    if (adopted) {
      this.#updateRoots();
    }
  }

  /**
   * Handle a watcher backend's report that it no longer watches its root.
   */
  #onRootLost(absoluteRoot: string): void {
    const record = Array.from(this.#rootRecords.values()).find(
      r => r.container == null && path.resolve(r.absolutePath) === absoluteRoot,
    );
    if (
      record == null ||
      absoluteRoot === path.resolve(this.#options.rootDir)
    ) {
      debug('Ignoring the loss of the watch of %s', absoluteRoot);
      return;
    }
    debug('Re-establishing %s', absoluteRoot);
    this.#transitionRoot(record);
  }

  async #crawlAndWatchRoot(record: RootRecord): Promise<void> {
    const {absolutePath: absoluteRoot} = record;
    const watcher = this.#watcher;
    const fileSystem = this.#fileSystem;
    invariant(
      watcher != null && fileSystem != null,
      'Expected build() to have set #watcher and #fileSystem',
    );
    // Watch before crawling, so that a change made during the crawl is still
    // reported.
    await watcher.watchRoot(absoluteRoot);
    await this.#applyRootDelta(record, fileSystem, () =>
      watcher.recrawl(
        this.#pathUtils.absoluteToNormal(absoluteRoot),
        fileSystem,
      ),
    );
  }

  async #unwatchAndClearRoot(record: RootRecord): Promise<void> {
    const {absolutePath: absoluteRoot} = record;
    const watcher = this.#watcher;
    const fileSystem = this.#fileSystem;
    invariant(
      watcher != null && fileSystem != null,
      'Expected build() to have set #watcher and #fileSystem',
    );
    await watcher.unwatchRoot(absoluteRoot);
    // A pending root's absence is known, so paths under it are mapped too.
    await this.#applyRootDelta(record, fileSystem, async () => {
      // Against an empty listing, every file under the root is removed.
      const {changedFiles, removedFiles} = fileSystem.getDifference(new Map(), {
        subpath: this.#pathUtils.absoluteToNormal(absoluteRoot),
      });
      return {changedFiles, removedFiles};
    });
  }

  /**
   * Tell the file system which roots' files it holds, i.e. the configured
   * roots and those added roots whose files have been applied.
   */
  #updateMappedRoots(): void {
    const mappedRoots = [];
    for (const record of this.#rootRecords.values()) {
      if (record.mapped) {
        mappedRoots.push(record.absolutePath);
      }
    }
    this.#fileSystem?.setRoots(mappedRoots);
  }

  /**
   * Apply a delta under a root to the built file system, serialized with
   * watcher events, then map the root and emit a 'change' event for the delta.
   */
  async #applyRootDelta(
    record: RootRecord,
    fileSystem: TreeFS,
    getDelta: () => Promise<CrawlResult>,
  ): Promise<void> {
    const applied = this.#changeQueue.then(async () => {
      // Apply pending watcher events first, so that the delta is computed
      // against the current file system.
      this.#flushPendingChanges?.();
      const delta = await getDelta();
      // end() may have been called while computing or applying the delta.
      const abortSignal = this.#crawlerAbortController.signal;
      abortSignal.throwIfAborted();
      const {changeAggregator, pluginChanges} = await this.#applyFileDelta(
        fileSystem,
        this.#plugins,
        delta,
      );
      abortSignal.throwIfAborted();
      if (!record.mapped) {
        record.mapped = true;
        this.#updateMappedRoots();
      }
      if (changeAggregator.getSize() === 0) {
        return;
      }
      const changeEvent: ChangeEvent = {
        changes: changeAggregator.getMappedView(toPublicMetadata),
        logger: null,
        pluginChanges,
        rootDir: this.#options.rootDir,
      };
      this.emit('change', changeEvent);
    });
    this.#changeQueue = applied.catch(() => {});
    await applied;
  }

  /**
   * 1. read data from the cache or create an empty structure.
   */
  async read(): Promise<?CacheData> {
    let data: ?CacheData;
    this.#startupPerfLogger?.point('read_start');
    try {
      data = await this.#cacheManager.read();
    } catch (e) {
      this.#console.warn(
        'Error while reading cache, falling back to a full crawl:\n',
        e,
      );
      this.#startupPerfLogger?.annotate({
        string: {cacheReadError: e.toString()},
      });
    }
    this.#startupPerfLogger?.point('read_end');
    return data;
  }

  async #createWatcher(): Promise<Watcher> {
    const {
      additionalBasenames,
      additionalFiles,
      computeSha1,
      enableSymlinks,
      extensions,
      ignorePattern,
      retainAllFiles,
      roots,
      rootDir,
      watch,
      watchmanDeferStates,
    } = this.#options;

    this.#watcher = new Watcher({
      abortSignal: this.#crawlerAbortController.signal,
      additionalBasenames,
      additionalFiles,
      computeSha1,
      console: this.#console,
      crawl: this.#crawler,
      enableSymlinks,
      extensions,
      // Files whose names start with this prefix are health check files, which
      // are left out of the crawl and the watcher's changes. Every name starts
      // with an empty prefix, so the default is used instead.
      healthCheckFilePrefix:
        this.#options.healthCheck.filePrefix || '.metro-health-check',
      // TODO: Refactor out the two different ignore strategies here.
      ignoreForCrawl: filePath => {
        const ignoreMatched = ignorePattern.test(filePath);
        return (
          ignoreMatched || (!retainAllFiles && filePath.includes(NODE_MODULES))
        );
      },
      ignorePatternForWatch: ignorePattern,
      perfLogger: this.#startupPerfLogger,
      rootDir,
      roots,
      // A supplied crawler makes the Watchman capability probe - which spawns
      // watchman - pointless.
      useWatchman: this.#crawler == null && (await this.#shouldUseWatchman()),
      watch,
      watchmanDeferStates,
    });
    const watcher = this.#watcher;
    watcher.on('status', status => this.emit('status', status));
    // A watch failed, so the file map may miss changes from now on. With no
    // 'error' listener, this ends the process.
    watcher.on('error', (error: WatchError) => this.emit('error', error));
    return watcher;
  }

  /**
   * 2. crawl the file system.
   */
  async #buildFileDelta(
    previousState: CrawlerOptions['previousState'],
  ): Promise<CrawlResult> {
    this.#startupPerfLogger?.point('buildFileDelta_start');
    const watcher = this.#watcher;
    invariant(watcher != null, 'Expected #createWatcher() to have been called');
    const result = await watcher.crawl(previousState);
    this.#startupPerfLogger?.point('buildFileDelta_end');
    return result;
  }

  #maybeReadLink(normalPath: Path, fileMetadata: FileMetadata): ?Promise<void> {
    // If we only need to read a link, it's more efficient to do it in-band
    // (with async file IO) than to have the overhead of worker IO.
    if (fileMetadata[H.SYMLINK] === 1) {
      return fsPromises
        .readlink(this.#pathUtils.normalToAbsolute(normalPath))
        .then(symlinkTarget => {
          fileMetadata[H.VISITED] = 1;
          fileMetadata[H.SYMLINK] = normalizePathSeparatorsToPosix(
            this.#pathUtils.resolveSymlinkToNormal(normalPath, symlinkTarget),
          );
        });
    }
    return null;
  }

  /** Update every plugin with a batch and collect their summaries. */
  #updatePlugins(
    changeAggregator: FileSystemChangeAggregator,
  ): Map<string, unknown> {
    const pluginChanges = new Map<string, unknown>();
    this.#plugins.forEach(({plugin, dataIdx}) => {
      const summary = plugin.onChanged(
        changeAggregator.getMappedView(
          dataIdx != null ? metadata => metadata[dataIdx] : () => null,
        ),
      );
      if (summary != null) {
        pluginChanges.set(plugin.name, summary);
      }
    });
    return pluginChanges;
  }

  async #applyFileDelta(
    fileSystem: MutableFileSystem,
    plugins: ReadonlyArray<IndexedPlugin>,
    delta: Readonly<{
      changedFiles: FileData,
      removedFiles: ReadonlySet<CanonicalPath>,
      clocks?: WatchmanClocks,
    }>,
  ): Promise<{
    changeAggregator: FileSystemChangeAggregator,
    pluginChanges: ReadonlyMap<string, unknown>,
  }> {
    this.#startupPerfLogger?.point('applyFileDelta_start');
    const {changedFiles, removedFiles} = delta;
    this.#startupPerfLogger?.point('applyFileDelta_preprocess_start');
    // Remove files first so that we don't mistake moved modules
    // modules as duplicates.
    this.#startupPerfLogger?.point('applyFileDelta_remove_start');
    const changeAggregator = new FileSystemChangeAggregator();
    for (const relativeFilePath of removedFiles) {
      fileSystem.remove(relativeFilePath, changeAggregator);
    }
    this.#startupPerfLogger?.point('applyFileDelta_remove_end');

    const readLinkPromises: Array<Promise<void>> = [];
    const readLinkErrors: Array<{
      normalFilePath: string,
      error: Error & {code?: string, ...},
    }> = [];
    const filesToProcess: Array<[string, FileMetadata]> = [];

    for (const [normalFilePath, fileData] of changedFiles) {
      // A crawler may preserve the H.VISITED flag to indicate that the file
      // contents are unchanged and it doesn't need visiting again.
      if (fileData[H.VISITED] === 1) {
        continue;
      }

      if (fileData[H.SYMLINK] === 0) {
        filesToProcess.push([normalFilePath, fileData]);
      } else {
        const maybeReadLink = this.#maybeReadLink(normalFilePath, fileData);
        if (maybeReadLink) {
          readLinkPromises.push(
            maybeReadLink.catch(error => {
              readLinkErrors.push({normalFilePath, error});
            }),
          );
        }
      }
    }
    this.#startupPerfLogger?.point('applyFileDelta_preprocess_end');

    debug(
      'Found %d added/modified files and %d symlinks.',
      filesToProcess.length,
      readLinkPromises.length,
    );

    this.#startupPerfLogger?.point('applyFileDelta_process_start');
    const [batchResult] = await Promise.all([
      this.#fileProcessor.processBatch(filesToProcess, {
        computeSha1: this.#options.computeSha1,
        maybeReturnContent: false,
      }),
      Promise.all(readLinkPromises),
    ]);
    this.#startupPerfLogger?.point('applyFileDelta_process_end');

    // It's possible that a file could be deleted (or become unreadable)
    // between being seen by the crawler and our attempt to process it, or be
    // unreadable to begin with. For our purposes, this is equivalent to the
    // file being deleted before the crawl, being absent from `changedFiles`,
    // and (if we loaded from cache, and the file existed previously) possibly
    // being reported in `removedFiles`.
    //
    // Treat the file accordingly - don't add it to `FileSystem`, and remove
    // it if it already exists. We're not emitting events at this point in
    // startup, so there's nothing more to do.
    this.#startupPerfLogger?.point('applyFileDelta_missing_start');
    for (const {normalFilePath, error} of batchResult.errors.concat(
      readLinkErrors,
    )) {
      /* $FlowFixMe[incompatible-type] Error exposed after improved typing of
       * Array.{includes,indexOf,lastIndexOf} */
      if (['ENOENT', 'EACCES'].includes(error.code)) {
        delta.changedFiles.delete(normalFilePath);
        fileSystem.remove(normalFilePath, changeAggregator);
      } else {
        // Anything else is fatal.
        throw error;
      }
    }

    this.#startupPerfLogger?.point('applyFileDelta_missing_end');

    this.#startupPerfLogger?.point('applyFileDelta_add_start');
    fileSystem.bulkAddOrModify(changedFiles, changeAggregator);
    this.#startupPerfLogger?.point('applyFileDelta_add_end');

    this.#startupPerfLogger?.point('applyFileDelta_updatePlugins_start');
    const pluginChanges = this.#updatePlugins(changeAggregator);
    this.#startupPerfLogger?.point('applyFileDelta_updatePlugins_end');
    this.#startupPerfLogger?.point('applyFileDelta_end');

    return {changeAggregator, pluginChanges};
  }

  /**
   * 4. Serialize a snapshot of our raw data via the configured cache manager
   */
  async #takeSnapshotAndPersist(
    fileSystem: MutableFileSystem,
    clocks: WatchmanClocks,
    plugins: ReadonlyArray<IndexedPlugin>,
    changedSinceCacheRead: boolean,
  ) {
    this.#startupPerfLogger?.point('persist_start');
    await this.#cacheManager.write(
      () => ({
        clocks: new Map(clocks),
        fileSystemData: fileSystem.getSerializableState(),
        plugins: new Map(
          plugins.map(({plugin}) => [
            plugin.name,
            plugin.getSerializableSnapshot(),
          ]),
        ),
      }),
      {
        changedSinceCacheRead,
        eventSource: {
          onChange: cb => {
            // Inform the cache about changes to internal state, including:
            //  - File system changes
            this.on('change', cb);
            //  - Changes to stored metadata, e.g. on lazy processing.
            this.on('metadata', cb);
            return () => {
              this.removeListener('change', cb);
              this.removeListener('metadata', cb);
            };
          },
        },
        onWriteError: error => {
          this.#console.warn('[metro-file-map] Cache write error\n:', error);
        },
      },
    );
    this.#startupPerfLogger?.point('persist_end');
  }

  /**
   * Watch mode
   */
  async #watch(
    fileSystem: MutableFileSystem,
    clocks: WatchmanClocks,
    plugins: ReadonlyArray<IndexedPlugin>,
  ): Promise<void> {
    this.#startupPerfLogger?.point('watch_start');
    if (!this.#options.watch) {
      this.#startupPerfLogger?.point('watch_end');
      return;
    }

    const additionalBasenameSet = new Set(this.#options.additionalBasenames);
    const isIncludedFile = (filePath: string) =>
      this.#options.extensions.some(ext => filePath.endsWith(ext)) ||
      additionalBasenameSet.has(path.basename(filePath));
    const additionalFileSet = new Set(this.#options.additionalFiles);

    let nextEmit: ?{
      events: Array<InternalEnqueuedEvent>,
      firstEventTimestamp: number,
      firstEnqueuedTimestamp: number,
    } = null;

    const emitChange = () => {
      if (nextEmit == null) {
        // Nothing to emit
        return;
      }
      const {events, firstEventTimestamp, firstEnqueuedTimestamp} = nextEmit;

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
        this.#updateClock(clocks, clock);
      }

      const changeSize = changeAggregator.getSize();

      if (changeSize === 0) {
        // We had events, but they've exactly cancelled each other out, reset
        // so that timers are correct for the next change.
        nextEmit = null;
        return;
      }

      const _netChange = changeAggregator.getView();
      const pluginChanges = this.#updatePlugins(changeAggregator);

      const changesWithMetadata =
        changeAggregator.getMappedView(toPublicMetadata);

      const hmrPerfLogger = this.#options.perfLoggerFactory?.('HMR', {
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
      const changeEvent: ChangeEvent = {
        changes: changesWithMetadata,
        logger: hmrPerfLogger,
        pluginChanges,
        rootDir: this.#options.rootDir,
      };
      this.emit('change', changeEvent);
      nextEmit = null;
    };

    const onChange = (change: WatcherBackendChangeEvent) => {
      if (change.event === 'lost') {
        this.#onRootLost(change.root);
        return;
      }
      const absoluteFilePath = path.join(
        change.root,
        normalizePathSeparatorsToSystem(change.relativePath),
      );

      // Recrawl events bypass normal filtering - they trigger a full subdirectory scan
      if (
        change.event !== 'recrawl' &&
        change.metadata &&
        // Ignore all directory events
        (change.metadata.type === 'd' ||
          // Ignore regular files the map does not include
          (change.metadata.type === 'f' &&
            !isIncludedFile(change.relativePath) &&
            !additionalFileSet.has(absoluteFilePath)) ||
          // Don't emit events relating to symlinks if enableSymlinks: false
          (!this.#options.enableSymlinks && change.metadata?.type === 'l'))
      ) {
        return;
      }

      // Ignore files (including symlinks) whose path matches ignorePattern
      // (we don't ignore node_modules in watch mode)
      if (this.#options.ignorePattern.test(absoluteFilePath)) {
        return;
      }

      const relativeFilePath =
        this.#pathUtils.absoluteToNormal(absoluteFilePath);

      const onChangeStartTime = performance.timeOrigin + performance.now();

      const enqueueEvent = (event: InternalEnqueuedEvent) => {
        nextEmit ??= {
          events: [],
          firstEnqueuedTimestamp: performance.timeOrigin + performance.now(),
          firstEventTimestamp: onChangeStartTime,
        };
        nextEmit.events.push(event);
      };

      this.#changeQueue = this.#changeQueue
        .then(async () => {
          // If we get duplicate events for the same file, ignore them.
          if (
            nextEmit != null &&
            nextEmit.events.find(
              event =>
                event.type === change.event &&
                event.relativeFilePath === relativeFilePath &&
                ((!event.metadata && !change.metadata) ||
                  (event.metadata &&
                    change.metadata &&
                    event.metadata[H.MTIME] != null &&
                    change.metadata.modifiedTime != null &&
                    event.metadata[H.MTIME] === change.metadata.modifiedTime)),
            )
          ) {
            return null;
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
              if (change.metadata.type === 'l') {
                await this.#maybeReadLink(relativeFilePath, fileMetadata);
              } else {
                await this.#fileProcessor.processRegularFile(
                  relativeFilePath,
                  fileMetadata,
                  {
                    computeSha1: this.#options.computeSha1,
                    maybeReturnContent: false,
                  },
                );
              }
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
          } else if (change.event === 'recrawl') {
            // Recrawl event: flush pending changes and re-crawl the directory
            emitChange();

            // The relativePath is relative to the watcher root (change.root),
            // but we need a path relative to rootDir for the recrawl.
            const absoluteDirPath = path.join(
              change.root,
              normalizePathSeparatorsToSystem(change.relativePath),
            );
            const subpath = this.#pathUtils.absoluteToNormal(absoluteDirPath);

            // Crawl the specific subdirectory
            const watcher = this.#watcher;
            invariant(watcher != null, 'Watcher must be initialized');
            const crawlResult = await watcher.recrawl(subpath, fileSystem);
            this.#updateClock(clocks, change.clock);

            // Skip if no changes
            if (
              crawlResult.changedFiles.size === 0 &&
              crawlResult.removedFiles.size === 0
            ) {
              return null;
            }

            // Reuse the same batch processing logic as build()
            const {
              changeAggregator: recrawlChangeAggregator,
              pluginChanges: recrawlPluginChanges,
            } = await this.#applyFileDelta(
              fileSystem,
              this.#plugins,
              crawlResult,
            );

            // Skip emit if no changes after processing
            if (recrawlChangeAggregator.getSize() === 0) {
              return null;
            }

            // Emit changes directly
            const changesWithMetadata =
              recrawlChangeAggregator.getMappedView(toPublicMetadata);

            const changeEvent: ChangeEvent = {
              changes: changesWithMetadata,
              logger: null,
              pluginChanges: recrawlPluginChanges,
              rootDir: this.#options.rootDir,
            };
            this.emit('change', changeEvent);
          } else {
            throw new Error(
              `metro-file-map: Unrecognized event type from watcher: ${change.event}`,
            );
          }
          return null;
        })
        .catch((error: Error) => {
          // A recrawl that failed for lack of resources leaves the file map
          // out of date, as a failed watch does.
          if (error instanceof ResourceLimitError) {
            this.emit(
              'error',
              new WatchError(this.#options.rootDir, error.error),
            );
            return;
          }
          this.#console.error(
            // $FlowFixMe[incompatible-type]
            `metro-file-map: watch error:\n  ${error.stack}\n`,
          );
        });
    };

    this.#flushPendingChanges = emitChange;
    this.#changeInterval = setInterval(emitChange, CHANGE_INTERVAL);

    invariant(
      this.#watcher != null,
      'Expected #watcher to have been initialised by build()',
    );
    try {
      await this.#watcher.watch(onChange, clocks);
    } catch (error) {
      this.#stopChangePolling();
      throw error;
    }

    if (this.#options.healthCheck.enabled) {
      const performHealthCheck = () => {
        if (!this.#watcher) {
          return;
        }
        // $FlowFixMe[unused-promise]
        this.#watcher
          .checkHealth(this.#options.healthCheck.timeout)
          .then(result => {
            this.emit('healthCheck', result);
          });
      };
      performHealthCheck();
      this.#healthCheckInterval = setInterval(
        performHealthCheck,
        this.#options.healthCheck.interval,
      );
    }
    this.#startupPerfLogger?.point('watch_end');
  }

  #stopChangePolling(): void {
    if (this.#changeInterval != null) {
      clearInterval(this.#changeInterval);
    }
    this.#changeInterval = null;
    this.#flushPendingChanges = null;
  }

  async end(): Promise<void> {
    this.#stopChangePolling();
    if (this.#healthCheckInterval) {
      clearInterval(this.#healthCheckInterval);
    }

    this.#crawlerAbortController.abort();
    for (const record of this.#rootRecords.values()) {
      record.poller?.stop();
      record.poller = null;
    }

    await Promise.all([
      this.#fileProcessor.end(),
      this.#watcher?.close(),
      this.#cacheManager.end(),
    ]);
  }

  async #shouldUseWatchman(): Promise<boolean> {
    if (!this.#options.useWatchman) {
      return false;
    }
    if (!this.#canUseWatchmanPromise) {
      this.#canUseWatchmanPromise = checkWatchmanCapabilities(
        WATCHMAN_REQUIRED_CAPABILITIES,
      )
        .then(({version}) => {
          this.#startupPerfLogger?.annotate({
            string: {
              watchmanVersion: version,
            },
          });
          return true;
        })
        .catch(e => {
          // TODO: Advise people to either install Watchman or set
          // `useWatchman: false` here?
          this.#startupPerfLogger?.annotate({
            string: {
              watchmanFailedCapabilityCheck: e?.message ?? '[missing]',
            },
          });
          return false;
        });
    }
    return this.#canUseWatchmanPromise;
  }

  #getNextChangeID(): number {
    if (this.#changeID >= Number.MAX_SAFE_INTEGER) {
      this.#changeID = 0;
    }
    return ++this.#changeID;
  }

  #updateClock(clocks: WatchmanClocks, newClock?: ?ChangeEventClock): void {
    if (newClock == null) {
      return;
    }
    const [absoluteWatchRoot, clockSpec] = newClock;
    const relativeFsRoot = this.#pathUtils.absoluteToNormal(absoluteWatchRoot);
    clocks.set(normalizePathSeparatorsToPosix(relativeFsRoot), clockSpec);
  }

  static H: HType = H;
}

const toPublicMetadata = (
  metadata: Readonly<FileMetadata>,
): ChangedFileMetadata => ({
  isSymlink: metadata[H.SYMLINK] !== 0,
  modifiedTime: metadata[H.MTIME] ?? null,
});

// TODO: Replace with it.map() from Node 22+
const mapIterable: <T, S>(
  it: Iterable<T>,
  fn: (item: T) => S,
) => IteratorObject<S, void, void> = (it, fn) =>
  (function* mapped() {
    for (const item of it) {
      yield fn(item);
    }
  })();
