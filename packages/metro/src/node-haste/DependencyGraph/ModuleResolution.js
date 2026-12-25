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
  ResolutionObservations,
  TransformResultDependency,
} from '../../DeltaBundler/types';
import type {CodeFrameLocation} from '../../lib/formatCodeFrame';
import type {Reporter} from '../../lib/reporting';
import type {ResolverInputOptions} from '../../shared/types';
import type {
  CustomResolver,
  FileCandidates,
  FileSystemLookup,
  Resolution,
  ResolveAsset,
} from 'metro-resolver';
import type {PackageForModule, PackageJson} from 'metro-resolver/private/types';

import formatCodeFrame from '../../lib/formatCodeFrame';
import {deriveVirtualModulePath} from '../../lib/modulePath';
import invariant from 'invariant';
import * as Resolver from 'metro-resolver';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';

type Options = Readonly<{
  assetExts: ReadonlySet<string>,
  disableHierarchicalLookup: boolean,
  emptyModulePath: string,
  extraNodeModules: ?any,
  fileSystemLookup: (
    filePath: string,
    observations?: ?ResolutionObservations,
  ) => ReturnType<FileSystemLookup>,
  // What the file map holds at a path, absolute or relative to the project root,
  // without following a symlink there: 'f' for a regular file, 'd' for a
  // directory, 'l' for a symlink.
  fileSystemPathType: (filePath: string) => 'f' | 'd' | 'l' | null,
  getHasteModulePath: (name: string, platform: ?string) => ?string,
  getHastePackagePath: (name: string, platform: ?string) => ?string,
  // Whether any file can have a Haste name. If not, lookups are not observed.
  isHasteEnabled: boolean,
  mainFields: ReadonlyArray<string>,
  getPackage: (
    packageJsonPath: string,
    observations?: ?ResolutionObservations,
  ) => ?PackageJson,
  getPackageForModule: (
    absolutePath: string,
    observations?: ?ResolutionObservations,
  ) => ?PackageForModule,
  nodeModulesPaths: ReadonlyArray<string>,
  preferNativePlatform: boolean,
  projectRoot: string,
  reporter: Reporter,
  resolveAsset: (
    dirPath: string,
    assetName: string,
    extension: string,
    observations?: ?ResolutionObservations,
  ) => ReturnType<ResolveAsset>,
  resolveRequest: ?CustomResolver,
  schemeResolvers: Readonly<{[scheme: string]: CustomResolver}>,
  sourceExts: ReadonlyArray<string>,
  unstable_allowVirtualModules: boolean,
  unstable_applyBrowserSpecAfterExports: boolean,
  unstable_conditionNames: ReadonlyArray<string>,
  unstable_conditionsByPlatform: Readonly<{
    [platform: string]: ReadonlyArray<string>,
  }>,
  unstable_enablePackageExports: boolean,
  unstable_resolveExportsFromPackageRoot: boolean,
}>;

// What a failed resolution observed, as `ResolutionObservations`, with what the
// file map held at each path when it failed. Paths are relative to `rootDir`,
// and paths outside it start with '..'.
//
// Each path maps to what the file map held there, without following a symlink:
// 'f' for a regular file, 'd' for a directory, 'l' for a symlink, or null for
// nothing. `existence` holds each path a lookup ended at, which is a symlink
// only where Metro stopped following a cycle or an overlong chain of them.
// `content` holds each regular file whose contents were read, directory that
// was listed, and symlink that was traversed.
//
// null means only that the file map has nothing there. The path may still exist
// outside the file map's roots, or be excluded by `resolver.blockList`. A
// missing entry is the topmost missing segment of the path looked up, so it can
// be an ancestor of the candidate that was tried.
export type FailedResolutionObservations = Readonly<{
  rootDir: string,
  existence: ReadonlyMap<string, 'f' | 'd' | 'l' | null>,
  content: ReadonlyMap<string, 'f' | 'd' | 'l' | null>,
  haste: ?ReadonlySet<string>,
}>;

// Same shape for every record, to keep lookups monomorphic.
export function createObservations(): {...ResolutionObservations} {
  return {lookups: [], haste: null};
}

// Most resolutions never consult Haste, so the set is created on demand.
function addHasteName(
  observations: {...ResolutionObservations},
  name: string,
): void {
  let names = observations.haste;
  if (names == null) {
    names = new Set<string>();
    observations.haste = names;
  }
  names.add(name);
}

// The failures `ModuleResolver` reports as `UnableToResolveError`.
function isResolutionFailure(error: unknown): boolean {
  return (
    error instanceof Resolver.FailedToResolvePathError ||
    error instanceof Resolver.FailedToResolveUnsupportedError ||
    error instanceof Resolver.FailedToResolveNameError
  );
}

export class ModuleResolver {
  _options: Options;
  // A module representing the project root, used as the origin when resolving `emptyModulePath`.
  _projectRootFakeModulePath: string;
  // An empty module, the result of resolving `emptyModulePath` from the project
  // root, with what resolving it observed.
  _cachedEmptyModule: ?{
    resolution: BundlerResolution,
    observations: ResolutionObservations,
  };
  _isResolvingEmptyModule: boolean = false;
  // The capabilities of a resolution that records nothing, created once.
  _unobserved: Readonly<{
    fileSystemLookup: FileSystemLookup,
    getPackage: (packageJsonPath: string) => ?PackageJson,
    getPackageForModule: (absolutePath: string) => ?PackageForModule,
    resolveAsset: ResolveAsset,
  }>;

  constructor(options: Options) {
    this._options = options;
    const {
      fileSystemLookup,
      getPackage,
      getPackageForModule,
      projectRoot,
      resolveAsset,
    } = this._options;
    this._projectRootFakeModulePath = path.join(projectRoot, '_');
    this._unobserved = {
      fileSystemLookup: filePath => fileSystemLookup(filePath),
      getPackage: packageJsonPath => getPackage(packageJsonPath),
      getPackageForModule: absolutePath => getPackageForModule(absolutePath),
      resolveAsset: (dirPath, assetName, extension) =>
        resolveAsset(dirPath, assetName, extension),
    };
  }

  _getEmptyModule(
    observations: ?{...ResolutionObservations},
  ): BundlerResolution {
    let emptyModule = this._cachedEmptyModule;
    if (!emptyModule) {
      const {emptyModulePath} = this._options;
      if (this._isResolvingEmptyModule) {
        throw new Error(
          `\`resolver.emptyModulePath\` ('${emptyModulePath}') resolved to an ` +
            'empty module. A custom `resolver.resolveRequest` must delegate ' +
            'this specifier to `context.resolveRequest`, or resolve it to a file.',
        );
      }
      this._isResolvingEmptyModule = true;
      const recorded = createObservations();
      try {
        emptyModule = {
          resolution: this.resolveDependency(
            this._projectRootFakeModulePath,
            {
              data: {
                asyncType: null,
                isESMImport: false,
                key: emptyModulePath,
                locs: [],
              },
              name: emptyModulePath,
            },
            false,
            null,
            /* resolverOptions */ {dev: false},
            recorded,
          ),
          observations: recorded,
        };
      } finally {
        this._isResolvingEmptyModule = false;
      }
      this._cachedEmptyModule = emptyModule;
    }
    // The empty module's resolution is cached, so add what it observed.
    // `metro-resolver` doesn't consult Haste for it, but a custom resolver may.
    if (observations != null) {
      const emptyObservations = emptyModule.observations;
      observations.lookups.push(...emptyObservations.lookups);
      for (const name of emptyObservations.haste ?? []) {
        addHasteName(observations, name);
      }
    }
    return emptyModule.resolution;
  }

  resolveDependency(
    originModulePath: string,
    dependency: TransformResultDependency,
    allowHaste: boolean,
    platform: string | null,
    resolverOptions: ResolverInputOptions,
    observations?: ?{...ResolutionObservations},
  ): BundlerResolution {
    try {
      const result = this._resolve(
        originModulePath,
        dependency,
        allowHaste,
        platform,
        resolverOptions,
        observations,
        this._logWarning,
      );
      return this._getFileResolvedModule(result, observations);
    } catch (error) {
      const failureObservations = isResolutionFailure(error)
        ? this._describeFailedResolution(
            observations ??
              this._observeFailedResolution(
                originModulePath,
                dependency,
                allowHaste,
                platform,
                resolverOptions,
              ),
          )
        : null;
      if (error instanceof Resolver.FailedToResolvePathError) {
        const {candidates} = error;
        throw new UnableToResolveError(
          originModulePath,
          dependency.name,
          '\n\nNone of these files exist:\n' +
            [candidates.file, candidates.dir]
              .filter(Boolean)
              .map(
                candidates =>
                  `  * ${Resolver.formatFileCandidates(
                    this._removeRoot(candidates),
                  )}`,
              )
              .join('\n'),
          {
            cause: error,
            dependency,
            observations: failureObservations,
          },
        );
      } else if (error instanceof Resolver.FailedToResolveUnsupportedError) {
        throw new UnableToResolveError(
          originModulePath,
          dependency.name,
          error.message,
          {cause: error, dependency, observations: failureObservations},
        );
      } else if (error instanceof Resolver.FailedToResolveNameError) {
        const dirPaths = error.dirPaths;
        const extraPaths = error.extraPaths;
        const displayDirPaths = dirPaths
          .filter((dirPath: string) => {
            // Report only the directories resolution actually considered -
            // `resolveFromNodeModulesPath` gates candidates on this same test.
            const lookupResult = this._options.fileSystemLookup(dirPath);
            return lookupResult.exists && lookupResult.type === 'd';
          })
          .map(dirPath => path.relative(this._options.projectRoot, dirPath))
          .concat(extraPaths);

        const hint = displayDirPaths.length ? ' or in these directories:' : '';

        throw new UnableToResolveError(
          originModulePath,
          dependency.name,
          [
            `${dependency.name} could not be found within the project${
              hint || '.'
            }`,
            ...displayDirPaths.map((dirPath: string) => `  ${dirPath}`),
          ].join('\n'),
          {
            cause: error,
            dependency,
            observations: failureObservations,
          },
        );
      }
      throw error;
    }
  }

  /**
   * Replays a failed resolution, recording what it observes. Resolution is
   * synchronous and observes the file system only through the capabilities
   * bound in `_resolve`, so the replay sees the same state and fails the same
   * way. Returns null when the failure is expected (an optional dependency)
   * or when the replay does not fail.
   */
  _observeFailedResolution(
    originModulePath: string,
    dependency: TransformResultDependency,
    allowHaste: boolean,
    platform: string | null,
    resolverOptions: ResolverInputOptions,
  ): ?ResolutionObservations {
    if (dependency.data.isOptional === true) {
      return null;
    }
    const observations = createObservations();
    try {
      this._resolve(
        originModulePath,
        dependency,
        allowHaste,
        platform,
        resolverOptions,
        observations,
        // The first attempt has already logged any warnings.
        () => {},
      );
    } catch {
      return observations;
    }
    this._logWarning(
      `Resolving ${dependency.name} from ${originModulePath} failed, then ` +
        'succeeded on a retry. A custom resolver may be reading the file ' +
        'system outside its resolution context.',
    );
    return null;
  }

  /**
   * Looks up each entry of a failed resolution's record in the file map, so the
   * error says what Metro saw at each path without the caller looking it up
   * again, possibly after it has changed.
   */
  _describeFailedResolution(
    observations: ?ResolutionObservations,
  ): ?FailedResolutionObservations {
    if (observations == null) {
      return null;
    }
    const {fileSystemPathType, projectRoot} = this._options;
    const describe = (canonicalPaths: ReadonlySet<string>) => {
      const described = new Map<string, 'f' | 'd' | 'l' | null>();
      for (const canonicalPath of canonicalPaths) {
        described.set(canonicalPath, fileSystemPathType(canonicalPath));
      }
      return described;
    };
    return {
      rootDir: projectRoot,
      existence: describe(observations.existence),
      content: describe(observations.content),
      haste: observations.haste,
    };
  }

  /**
   * Resolves a dependency, recording what it observes into `observations` if
   * given. Capabilities are bound to the record, so a custom resolver's
   * lookups are recorded too.
   */
  _resolve(
    originModulePath: string,
    dependency: TransformResultDependency,
    allowHaste: boolean,
    platform: string | null,
    resolverOptions: ResolverInputOptions,
    observations: ?{...ResolutionObservations},
    logWarning: (message: string) => void,
  ): Resolution {
    const {
      assetExts,
      disableHierarchicalLookup,
      extraNodeModules,
      fileSystemLookup,
      getPackage,
      getPackageForModule,
      mainFields,
      nodeModulesPaths,
      preferNativePlatform,
      resolveAsset,
      resolveRequest,
      schemeResolvers,
      sourceExts,
      unstable_applyBrowserSpecAfterExports,
      unstable_conditionNames,
      unstable_conditionsByPlatform,
      unstable_enablePackageExports,
      unstable_resolveExportsFromPackageRoot,
    } = this._options;
    const observeHasteName =
      observations != null && this._options.isHasteEnabled
        ? (name: string) => addHasteName(observations, name)
        : null;

    return Resolver.resolve(
      {
        allowHaste,
        assetExts,
        customResolverOptions: resolverOptions.customResolverOptions ?? {},
        dependency,
        dev: resolverOptions.dev,
        disableHierarchicalLookup,
        extraNodeModules,
        // Capabilities are wrapped, so that more arguments from a custom
        // resolver (e.g. through `Array.prototype.map`) aren't taken for
        // observations.
        fileSystemLookup:
          observations == null
            ? this._unobserved.fileSystemLookup
            : filePath => fileSystemLookup(filePath, observations),
        getPackage:
          observations == null
            ? this._unobserved.getPackage
            : packageJsonPath => getPackage(packageJsonPath, observations),
        getPackageForModule:
          observations == null
            ? this._unobserved.getPackageForModule
            : absolutePath => getPackageForModule(absolutePath, observations),
        isESMImport: dependency.data.isESMImport,
        mainFields,
        nodeModulesPaths,
        originModulePath,
        preferNativePlatform,
        resolveAsset:
          observations == null
            ? this._unobserved.resolveAsset
            : (dirPath, assetName, extension) =>
                resolveAsset(dirPath, assetName, extension, observations),
        // Recorded by name, found or not: lookups fall back across platforms
        resolveHasteModule: (name: string) => {
          observeHasteName?.(name);
          return this._options.getHasteModulePath(name, platform);
        },
        resolveHastePackage: (name: string) => {
          observeHasteName?.(name);
          return this._options.getHastePackagePath(name, platform);
        },
        resolveRequest,
        schemeResolvers,
        sourceExts,
        unstable_applyBrowserSpecAfterExports,
        unstable_conditionNames,
        unstable_conditionsByPlatform,
        unstable_enablePackageExports,
        unstable_resolveExportsFromPackageRoot,
        unstable_logWarning: logWarning,
      },
      dependency.name,
      platform,
    );
  }

  /**
   * TODO: Return Resolution instead of coercing to BundlerResolution here
   */
  _getFileResolvedModule(
    resolution: Resolution,
    observations: ?{...ResolutionObservations},
  ): BundlerResolution {
    switch (resolution.type) {
      case 'sourceFile':
        return resolution;
      case 'assetFiles':
        // FIXME: we should forward ALL the paths/metadata,
        // not just an arbitrary item!
        const arbitrary = getArrayLowestItem(resolution.filePaths);
        invariant(arbitrary != null, 'invalid asset resolution');
        return {filePath: arbitrary, type: 'sourceFile'};
      case 'empty':
        return this._getEmptyModule(observations);
      case 'virtualModule':
        if (!this._options.unstable_allowVirtualModules) {
          throw new Error(
            'Virtual modules are not enabled. Set ' +
              '`resolver.unstable_allowVirtualModules` to `true` in your ' +
              'Metro config to enable them.',
          );
        }
        // A module with no base needs its dependencies resolved with a null
        // `originModulePath`, which `ResolutionContext` does not allow yet.
        // Lifting this is a breaking change to the resolver contract.
        const {virtualPath} = resolution;
        invariant(
          virtualPath != null,
          'Virtual modules without a virtualPath are not yet supported.',
        );
        const source =
          typeof resolution.source === 'string'
            ? Buffer.from(resolution.source, 'utf8')
            : resolution.source;
        return {
          type: 'virtualModule' as const,
          filePath: deriveVirtualModulePath(virtualPath),
          source,
          sha1: crypto.createHash('sha1').update(source).digest('hex'),
        };
      default:
        resolution.type as empty;
        throw new Error('invalid type');
    }
  }

  _logWarning = (message: string): void => {
    this._options.reporter.update({
      message,
      type: 'resolver_warning',
    });
  };

  _removeRoot(candidates: FileCandidates): FileCandidates {
    if (candidates.filePathPrefix) {
      candidates.filePathPrefix = path.relative(
        this._options.projectRoot,
        candidates.filePathPrefix,
      );
    }
    return candidates;
  }
}

function getArrayLowestItem(a: ReadonlyArray<string>): string | void {
  if (a.length === 0) {
    return undefined;
  }
  let lowest = a[0];
  for (let i = 1; i < a.length; ++i) {
    if (a[i] < lowest) {
      lowest = a[i];
    }
  }
  return lowest;
}

// $FlowFixMe[incompatible-type]
export class UnableToResolveError extends Error {
  /**
   * File path of the module that tried to require a module, ex. `/js/foo.js`.
   */
  originModulePath: string;
  /**
   * The name of the module that was required, no necessarily a path,
   * ex. `./bar`, or `invariant`.
   */
  targetModuleName: string;
  /**
   * Original error that causes this error
   */
  cause: ?Error;
  /**
   * Everything the failed resolution observed, by canonical path, with what
   * the file map held at each path when it failed. Not recorded for an optional
   * dependency, whose failure is expected, unless
   * `resolver.unstable_incrementalResolution` is enabled.
   */
  observations: ?FailedResolutionObservations;
  /**
   * Fixed type field in common with other Metro build errors.
   */
  readonly type: 'UnableToResolveError' = 'UnableToResolveError';

  constructor(
    originModulePath: string,
    targetModuleName: string,
    message: string,
    options?: Readonly<{
      dependency?: ?TransformResultDependency,
      cause?: Error,
      observations?: ?FailedResolutionObservations,
    }>,
  ) {
    super();
    this.originModulePath = originModulePath;
    this.targetModuleName = targetModuleName;
    // A failed optional dependency is expected, so skip the code frame, which
    // reads the origin file from disk.
    const codeFrameMessage =
      options?.dependency?.data.isOptional === true
        ? null
        : this.buildCodeFrameMessage(options?.dependency);
    this.message =
      util.format(
        'Unable to resolve module %s from %s: %s',
        targetModuleName,
        originModulePath,
        message,
      ) + (codeFrameMessage ? '\n' + codeFrameMessage : '');

    this.cause = options?.cause;
    this.observations = options?.observations;
  }

  buildCodeFrameMessage(dependency: ?TransformResultDependency): ?string {
    let file;
    try {
      file = fs.readFileSync(this.originModulePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EISDIR') {
        // We're probably dealing with a virtualised file system where
        // `this.originModulePath` doesn't actually exist on disk.
        // We can't show a code frame, but there's no need to let this I/O
        // error shadow the original module resolution error.
        return null;
      }
      throw error;
    }

    const location = dependency?.data.locs.length
      ? refineDependencyLocation(
          dependency.data.locs[0],
          file,
          this.targetModuleName,
        )
      : // TODO: Ultimately we shouldn't ever have to guess the location.
        guessDependencyLocation(file, this.targetModuleName);
    return formatCodeFrame(
      fs.readFileSync(this.originModulePath, 'utf8'),
      location,
      {forceColor: process.env.NODE_ENV !== 'test'},
    );
  }
}

// Given a source location for an import declaration or `require()` call (etc),
// return a location for the code frame in the resolution error.
function refineDependencyLocation(
  loc: BabelSourceLocation,
  fileContents: string,
  targetSpecifier: string,
): CodeFrameLocation {
  const lines = fileContents.split('\n');
  // If we can find the module name in range of the given loc, surrounded by
  // matching quotes, that's likely our specifier. Point to the first column of
  // the *last* valid occurrence.
  // Note that module names may not always be found in the source code verbatim,
  // whether because of escaping or because of exotic dependency APIs.
  for (let line = loc.end.line - 1; line >= loc.start.line - 1; line--) {
    // The error occurred in code that was added by a transform, then it
    // won't be present in the original source code.
    if (lines[line] == null) {
      continue;
    }
    const maxColumn =
      line === loc.end.line ? loc.end.column + 2 : lines[line].length;
    const minColumn = line === loc.start.line ? loc.start.column - 1 : 0;
    const lineStr = lines[line];
    const lineSlice = lineStr.slice(minColumn, maxColumn);
    for (
      let offset = lineSlice.lastIndexOf(targetSpecifier);
      offset !== -1 && // leave room for quotes
      offset > 0 &&
      offset < lineSlice.length - 1;
      offset = lineSlice.lastIndexOf(targetSpecifier, offset - 1)
    ) {
      const maybeQuoteBefore = lineSlice[minColumn + offset - 1];
      const maybeQuoteAfter =
        lineStr[minColumn + offset + targetSpecifier.length];
      if (isQuote(maybeQuoteBefore) && maybeQuoteBefore === maybeQuoteAfter) {
        return {
          start: {
            column: minColumn + offset,
            line: line + 1,
          },
        };
      }
    }
  }
  // Otherwise, if this is a single-line loc, return it exactly, as a range.
  if (loc.start.line === loc.end.line) {
    return {
      end: {
        column: loc.end.column,
        line: loc.end.line,
      },
      start: {
        column: loc.start.column,
        line: loc.start.line,
      },
    };
  }
  // Otherwise, point to the first column of the loc, to avoid including too
  // much unnecessary context.
  return {
    start: {
      column: loc.start.column,
      line: loc.start.line,
    },
  };
}

function guessDependencyLocation(
  fileContents: string,
  targetSpecifier: string,
) {
  const lines = fileContents.split('\n');
  let lineNumber = 0;
  let column: ?number = null;
  for (let line = 0; line < lines.length; line++) {
    const columnLocation = lines[line].lastIndexOf(targetSpecifier);
    if (columnLocation >= 0) {
      lineNumber = line;
      column = columnLocation;
      break;
    }
  }
  return {
    start: {column, line: lineNumber + 1},
  };
}

function isQuote(str: ?string): boolean {
  return str === '"' || str === "'" || str === '`';
}
