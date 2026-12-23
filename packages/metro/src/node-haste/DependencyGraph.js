/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

import type {
  BundlerResolution,
  LookupObservations,
  ResolutionObservations,
  TransformResultDependency,
} from '../DeltaBundler/types';
import type {DynamicRoot} from '../lib/dynamicRoots';
import type {ResolverInputOptions} from '../shared/types';
import type {ModuleResolver} from './DependencyGraph/ModuleResolution';
import type {ConfigT} from 'metro-config';
import type {
  ChangeEvent,
  DependencyPlugin,
  FileMapRoot,
  FileSystem,
  HasteMap,
  HealthCheckResult,
  WatcherStatus,
  default as MetroFileMap,
} from 'metro-file-map';

import {getDynamicRoots} from '../lib/dynamicRoots';
import {getMetroBabelRuntimePackageJsonPath} from '../lib/metroBabelRuntime';
import {getMetroRuntimePackageJsonPath} from '../lib/metroRuntime';
import createFileMap from './DependencyGraph/createFileMap';
import createModuleResolver from './DependencyGraph/createModuleResolver';
import ResolutionCache, {
  getOrCreateMap,
} from './DependencyGraph/ResolutionCache';
import {PackageCache} from './PackageCache';
import {
  AmbiguousModuleResolutionError,
  Logger,
  PackageResolutionError,
} from 'metro-core';
import canonicalize from 'metro-core/private/canonicalize';
import {DuplicateHasteCandidatesError} from 'metro-file-map';
import {InvalidPackageError} from 'metro-resolver';
import EventEmitter from 'node:events';
import path from 'node:path';
import nullthrows from 'nullthrows';

const {createActionStartEntry, createActionEndEntry, log} = Logger;

const NULL_PLATFORM = Symbol();

export default class DependencyGraph extends EventEmitter {
  _config: ConfigT;
  _haste: MetroFileMap;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  _fileSystem: FileSystem;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  #packageCache: PackageCache;
  _hasteMap: ?HasteMap;
  #dependencyPlugin: ?DependencyPlugin;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  _moduleResolver: ModuleResolver;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  _resolutionCache: Map<
    // Custom resolver options
    string | symbol,
    Map<
      // Origin folder
      string | symbol,
      Map<
        // Dependency name
        string | symbol,
        Map<
          // Platform
          string | symbol,
          BundlerResolution,
        >,
      >,
    >,
  >;
  // Holds resolutions in place of `_resolutionCache`, with
  // `resolver.unstable_incrementalResolution` on.
  readonly #incrementalResolutionCache: ?ResolutionCache;
  _initializedPromise: Promise<void>;
  #dynamicRoots: ReadonlyArray<DynamicRoot> = [];
  #dynamicRootsSource: ?ReadonlyArray<FileMapRoot> = null;

  constructor(
    config: ConfigT,
    options?: {
      readonly hasReducedPerformance?: boolean,
      readonly watch?: boolean,
    },
  ) {
    super();

    this._config = config;

    const {hasReducedPerformance, watch} = options ?? {};
    const initializingMetroLogEntry = log(
      createActionStartEntry('Initializing Metro'),
    );

    config.reporter.update({
      type: 'dep_graph_loading',
      hasReducedPerformance: !!hasReducedPerformance,
    });
    const {fileMap, hasteMap, dependencyPlugin} = createFileMap(config, {
      throwOnModuleCollision: false,
      watch,
    });
    this.#incrementalResolutionCache = config.resolver
      .unstable_incrementalResolution
      ? new ResolutionCache(hasteMap)
      : null;

    // We can have a lot of graphs listening to Haste for changes.
    // Bump this up to silence the max listeners EventEmitter warning.
    fileMap.setMaxListeners(1000);

    this._haste = fileMap;
    this._haste.on('status', status => this._onWatcherStatus(status));

    this._initializedPromise = fileMap.build().then(async ({fileSystem}) => {
      await this._addMetroRuntimeRoots();
      log(createActionEndEntry(initializingMetroLogEntry));
      config.reporter.update({type: 'dep_graph_loaded'});

      this._fileSystem = fileSystem;
      this._hasteMap = hasteMap;
      this.#dependencyPlugin = dependencyPlugin;

      this._haste.on('change', changeEvent => this._onHasteChange(changeEvent));
      this._haste.on('healthCheck', result =>
        this._onWatcherHealthCheck(result),
      );
      this._resolutionCache = new Map();
      this.#packageCache = new PackageCache({
        getClosestPackage: (absoluteModulePath, observations) =>
          this._getClosestPackage(absoluteModulePath, observations),
      });
      this._createModuleResolver();
    });
  }

  /**
   * `metro:runtime` and `metro:babel-runtime` resolve into the metro-runtime
   * that Metro depends on and its `@babel/runtime`, wherever they are
   * installed, so their files must be in the file map even when no configured
   * root contains them. metro-runtime is added first, so that an
   * `@babel/runtime` nested within it needs no root of its own.
   */
  async _addMetroRuntimeRoots(): Promise<void> {
    for (const getPackageJsonPath of [
      getMetroRuntimePackageJsonPath,
      getMetroBabelRuntimePackageJsonPath,
    ]) {
      let packageJsonPath;
      try {
        packageJsonPath = getPackageJsonPath();
      } catch {
        // Reported by the `metro:` scheme resolver, if it is ever used.
        continue;
      }
      await this._haste.addRoot(path.dirname(packageJsonPath));
    }
  }

  /**
   * Roots held by the file map in addition to `projectRoot` and
   * `watchFolders`. The same array is returned until the roots change.
   */
  getDynamicRoots(): ReadonlyArray<DynamicRoot> {
    const fileMapRoots = this._haste.getRoots();
    if (fileMapRoots !== this.#dynamicRootsSource) {
      this.#dynamicRoots = getDynamicRoots(fileMapRoots);
      this.#dynamicRootsSource = fileMapRoots;
    }
    return this.#dynamicRoots;
  }

  _onWatcherHealthCheck(result: HealthCheckResult) {
    this._config.reporter.update({type: 'watcher_health_check_result', result});
  }

  _onWatcherStatus(status: WatcherStatus) {
    this._config.reporter.update({type: 'watcher_status', status});
  }

  // Waits for the dependency graph to become ready after initialisation.
  // Don't read anything from the graph until this resolves.
  async ready(): Promise<void> {
    await this._initializedPromise;
  }

  _onHasteChange(changeEvent: ChangeEvent) {
    const {changes, rootDir} = changeEvent;
    if (this.#incrementalResolutionCache != null) {
      this.#incrementalResolutionCache.invalidate(changeEvent);
    } else {
      this._resolutionCache = new Map();
    }
    [
      ...changes.addedFiles,
      ...changes.modifiedFiles,
      ...changes.removedFiles,
    ].forEach(([canonicalPath]) =>
      this.#packageCache.invalidate(path.join(rootDir, canonicalPath)),
    );
    this._createModuleResolver();
    this.emit('change');
  }

  _createModuleResolver() {
    this._moduleResolver = createModuleResolver({
      config: this._config,
      fileSystem: this._fileSystem,
      hasteMap: this._hasteMap,
      packageCache: this.#packageCache,
    });
  }

  _getClosestPackage(
    absoluteModulePath: string,
    observations?: ?LookupObservations,
  ): ?{packageJsonPath: string, packageRelativePath: string} {
    const result = this._fileSystem.hierarchicalLookup(
      absoluteModulePath,
      'package.json',
      {
        breakOnSegment: 'node_modules',
        subpathType: 'f',
      },
      observations,
    );
    if (result != null && observations != null) {
      // The package's manifest is read, so its contents are observed too.
      observations.content.add(result.canonicalPath);
    }
    return result
      ? {
          packageJsonPath: result.absolutePath,
          packageRelativePath: result.containerRelativePath,
        }
      : null;
  }

  getAllFiles(): Array<string> {
    return nullthrows(this._fileSystem).getAllFiles();
  }

  /**
   * Used when watcher.unstable_lazySha1 is true
   */
  async getOrComputeSha1(
    mixedPath: string,
  ): Promise<{content?: Buffer, sha1: string}> {
    const result = await this._fileSystem.getOrComputeSha1(mixedPath);
    if (!result || !result.sha1) {
      throw new Error(`Failed to get the SHA-1 for: ${mixedPath}.
      Potential causes:
        1) The file is not watched. Ensure it is under the configured \`projectRoot\` or \`watchFolders\`.
        2) Check \`blockList\` in your metro.config.js and make sure it isn't excluding the file path.
        3) The file may have been deleted since it was resolved - try refreshing your app.
        4) Otherwise, this is a bug in Metro or the configured resolver - please report it.`);
    }
    return result;
  }

  getWatcher(): EventEmitter {
    return this._haste;
  }

  async end() {
    // A failed build is surfaced by ready(), and shouldn't prevent teardown.
    await this._initializedPromise.catch(() => {});
    await this._haste.end();
  }

  /** Given a search context, return a list of file paths matching the query. */
  matchFilesWithContext(
    from: string,
    context: Readonly<{
      /* Should search for files recursively. */
      recursive: boolean,
      /* Filter relative paths against a pattern. */
      filter: RegExp,
    }>,
  ): Iterable<string> {
    return this._fileSystem.matchFiles({
      rootDir: from,
      recursive: context.recursive,
      filter: context.filter,
      filterComparePosix: true,
      follow: true,
    });
  }

  resolveDependency(
    originModulePath: string,
    dependency: TransformResultDependency,
    platform: string | null,
    resolverOptions: ResolverInputOptions,

    // TODO: Fold assumeFlatNodeModules into resolverOptions and add to graphId
    extraOptions: {assumeFlatNodeModules: boolean} = {
      assumeFlatNodeModules: false,
    },
  ): BundlerResolution {
    const to = dependency.name;
    const isSensitiveToOriginFolder =
      // Resolution is always relative to the origin folder unless we assume a flat node_modules
      !extraOptions.assumeFlatNodeModules ||
      // Path requests are resolved relative to the origin folder
      to.includes('/') ||
      to === '.' ||
      to === '..' ||
      // Preserve standard assumptions under node_modules
      originModulePath.includes(path.sep + 'node_modules' + path.sep);

    // Compound key for the resolver cache
    const resolverOptionsKey =
      JSON.stringify(resolverOptions ?? {}, canonicalize) ?? '';
    const originKey = isSensitiveToOriginFolder
      ? path.dirname(originModulePath)
      : '';
    const targetKey =
      to + (dependency.data.isESMImport === true ? '\0esm' : '\0cjs');
    const platformKey = platform ?? NULL_PLATFORM;

    const incrementalResolutionCache = this.#incrementalResolutionCache;
    if (incrementalResolutionCache != null) {
      return incrementalResolutionCache.resolve(
        resolverOptionsKey,
        originKey,
        originModulePath,
        targetKey,
        platformKey,
        observations =>
          this.#resolveUncached(
            originModulePath,
            dependency,
            platform,
            resolverOptions,
            observations,
          ),
      );
    }

    // Traverse the resolver cache, which is a tree of maps
    const mapByResolverOptions = this._resolutionCache;
    const mapByOrigin = getOrCreateMap(
      mapByResolverOptions,
      resolverOptionsKey,
    );
    // A virtual module may be anchored at the importing module itself, so its
    // resolution is memoised per origin file rather than per directory: the
    // same specifier in two sibling files may be two modules. Only virtual
    // resolutions are stored per file, so the per-directory memo is checked
    // first and a hit there needs no second lookup.
    let resolution: ?BundlerResolution =
      mapByOrigin.get(originKey)?.get(targetKey)?.get(platformKey) ??
      mapByOrigin.get(originModulePath)?.get(targetKey)?.get(platformKey);

    if (!resolution) {
      resolution = this.#resolveUncached(
        originModulePath,
        dependency,
        platform,
        resolverOptions,
      );
    }

    const memoOriginKey =
      resolution.type === 'virtualModule' ? originModulePath : originKey;
    getOrCreateMap(getOrCreateMap(mapByOrigin, memoOriginKey), targetKey).set(
      platformKey,
      resolution,
    );
    return resolution;
  }

  #resolveUncached(
    originModulePath: string,
    dependency: TransformResultDependency,
    platform: string | null,
    resolverOptions: ResolverInputOptions,
    observations?: ?{...ResolutionObservations},
  ): BundlerResolution {
    try {
      return this._moduleResolver.resolveDependency(
        originModulePath,
        dependency,
        true,
        platform,
        resolverOptions,
        observations,
      );
    } catch (error) {
      if (error instanceof DuplicateHasteCandidatesError) {
        throw new AmbiguousModuleResolutionError(originModulePath, error);
      }
      if (error instanceof InvalidPackageError) {
        throw new PackageResolutionError({
          packageError: error,
          originModulePath,
          targetModuleName: dependency.name,
        });
      }
      throw error;
    }
  }

  /**
   * The modules given a resolution that a change event from the file map may
   * have invalidated, by the path each resolves from, found when first
   * iterated. May include those of other events received since the last
   * resolution. Null without `resolver.unstable_incrementalResolution`.
   */
  unstable_getInvalidatedModules(changeEvent: ChangeEvent): ?Iterable<string> {
    return this.#incrementalResolutionCache?.invalidate(changeEvent) ?? null;
  }

  doesFileExist = (filePath: string): boolean => {
    return this._fileSystem.exists(filePath);
  };

  getHasteName(filePath: string): string {
    const hasteName = this._hasteMap?.getModuleNameByPath(filePath);

    if (hasteName) {
      return hasteName;
    }

    return path.relative(this._config.projectRoot, filePath);
  }

  getDependencies(filePath: string): Array<string> {
    if (!this.#dependencyPlugin) {
      throw new Error(
        'getDependencies called but extractDependencies is false',
      );
    }
    return Array.from(
      nullthrows(this.#dependencyPlugin.getDependencies(filePath)),
    );
  }
}
