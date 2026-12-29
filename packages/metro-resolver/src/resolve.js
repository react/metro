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
  FileAndDirCandidates,
  FileCandidates,
  FileResolution,
  PackageForModule,
  Resolution,
  ResolutionContext,
  Result,
} from './types';

import FailedToResolveNameError from './errors/FailedToResolveNameError';
import FailedToResolvePathError from './errors/FailedToResolvePathError';
import FailedToResolveUnsupportedError from './errors/FailedToResolveUnsupportedError';
import formatFileCandidates from './errors/formatFileCandidates';
import InvalidPackageConfigurationError from './errors/InvalidPackageConfigurationError';
import InvalidPackageError from './errors/InvalidPackageError';
import PackageImportNotResolvedError from './errors/PackageImportNotResolvedError';
import PackagePathNotExportedError from './errors/PackagePathNotExportedError';
import {resolvePackageTargetFromExports} from './PackageExportsResolve';
import {resolvePackageTargetFromImports} from './PackageImportsResolve';
import {
  getPackageEntryPoint,
  matchSubpathFromMainFields,
  redirectModulePath,
  redirectPackageSubpath,
} from './PackageResolve';
import resolveAsset from './resolveAsset';
import isAssetFile from './utils/isAssetFile';
import {posixToSystemPath} from './utils/paths';
import path from 'node:path';

type ParsedBareSpecifier = Readonly<{
  isSinglePart: boolean,
  isValidPackageName: boolean,
  firstPart: string,
  normalizedSpecifier: string,
  packageName: string,
  posixSubpath: string,
}>;

export default function resolve(
  context: ResolutionContext,
  specifier: string,
  platform: string | null,
): Resolution {
  const resolveRequest = context.resolveRequest;
  if (
    resolveRequest &&
    // Prevent infinite recursion in the trivial case
    resolveRequest !== resolve
  ) {
    return resolveRequest(
      Object.freeze({...context, resolveRequest: resolve}),
      specifier,
      platform,
    );
  }

  let schemeError: ?FailedToResolveUnsupportedError;

  if (isRelativeImport(specifier) || path.isAbsolute(specifier)) {
    const result = resolveModulePath(context, specifier, platform);
    if (result.type === 'failed') {
      throw new FailedToResolvePathError(result.candidates);
    }
    return result.resolution;
  } else if (isSubpathImport(specifier)) {
    const pkg = context.getPackageForModule(context.originModulePath);
    const importsField = pkg?.packageJson.imports;

    if (pkg == null) {
      throw new PackageImportNotResolvedError({
        importSpecifier: specifier,
        reason: `Could not find a package.json file relative to module ${context.originModulePath}`,
      });
    } else if (importsField == null) {
      throw new PackageImportNotResolvedError({
        importSpecifier: specifier,
        reason: `Missing field "imports" in package.json. Check package.json at: ${pkg.rootPath}`,
      });
    } else {
      try {
        const packageImportsResult = resolvePackageTargetFromImports(
          context,
          pkg.rootPath,
          specifier,
          importsField,
          platform,
        );

        if (packageImportsResult != null) {
          return packageImportsResult;
        }
      } catch (e) {
        if (e instanceof PackageImportNotResolvedError) {
          context.unstable_logWarning(
            e.message +
              ' Falling back to file-based resolution. Consider updating the ' +
              'call site or checking there is a matching subpath inside "imports" of package.json.',
          );
        } else if (e instanceof InvalidPackageConfigurationError) {
          context.unstable_logWarning(
            e.message + ' Falling back to file-based resolution.',
          );
        } else {
          throw e;
        }
      }
    }
  } else if (specifier.indexOf(':') > 0 && URL.canParse(specifier)) {
    const schemeEnd = specifier.indexOf(':');
    const scheme = specifier.slice(0, schemeEnd).toLowerCase();
    const schemeResolvers = context.schemeResolvers;
    if (schemeResolvers != null && Object.hasOwn(schemeResolvers, scheme)) {
      try {
        return schemeResolvers[scheme](
          Object.freeze({...context, resolveRequest: resolve}),
          specifier,
          platform,
        );
      } catch (error: unknown) {
        // A scheme resolver that delegates back into default resolution (via
        // `context.resolveRequest`) may surface any resolution error. Preserve
        // those, so callers keep the structured failure (candidate paths, etc).
        if (isResolutionError(error)) {
          throw error;
        }
        // Otherwise a scheme resolver may throw a plain error to signal an
        // unsupported specifier (they need not depend on metro-resolver);
        // surface it as the resolver's typed error.
        throw new FailedToResolveUnsupportedError(
          error instanceof Error ? error.message : String(error),
          {cause: error},
        );
      }
    }

    // TODO: In a breaking change, we should throw this immediately.
    // For now, fall through in case the user is using scheme-like specifiers
    // for Haste, or in extraNodeModules, etc. Throw a scheme-specific error
    // if nothing else works.
    schemeError = new FailedToResolveUnsupportedError(
      `No resolver is registered for the '${scheme}:' URI scheme.`,
    );
  }

  const {originModulePath} = context;

  const closestPackageToOrigin = context.getPackageForModule(originModulePath);

  const maybeRedirectedSpecifier =
    closestPackageToOrigin != null
      ? matchSubpathFromMainFields(
          specifier,
          closestPackageToOrigin.packageJson,
          context.mainFields,
        )
      : null;

  // exclude
  if (maybeRedirectedSpecifier === false) {
    return {type: 'empty'};
  }

  // If the specifier was redirected to a relative path
  if (
    maybeRedirectedSpecifier != null &&
    closestPackageToOrigin != null && // Implied by maybeRedirectedSpecifier != null
    isRelativeImport(maybeRedirectedSpecifier)
  ) {
    // Per the "browser" spec: "All paths for browser fields are relative to
    // the package.json file location". `closestPackageToOrigin` is the package
    // that provided the redirect, so join relative paths to its `rootPath`.
    const absPath = path.resolve(
      closestPackageToOrigin.rootPath,
      maybeRedirectedSpecifier,
    );
    const result = resolveModulePath(context, absPath, platform);
    if (result.type === 'failed') {
      throw new FailedToResolvePathError(result.candidates);
    }
    return result.resolution;
  } else if (
    maybeRedirectedSpecifier != null &&
    closestPackageToOrigin != null && // Implied by maybeRedirectedSpecifier != null
    // An absolute path inside the file may not match the system's path separator
    (path.posix.isAbsolute(maybeRedirectedSpecifier) ||
      path.win32.isAbsolute(maybeRedirectedSpecifier))
  ) {
    throw new InvalidPackageConfigurationError({
      packagePath: closestPackageToOrigin.rootPath,
      reason:
        'Attempted to redirect import to an absolute path. ' +
        'This is not allowed by the "browser" spec.' +
        `\n  From: ${originModulePath}` +
        `\n  Import: ${specifier}` +
        `\n  Attempted redirect: ${maybeRedirectedSpecifier}`,
    });
  }

  // At this point, maybeRedirectedSpecifier is either null (not redirected),
  // and `specifier` is still bare, or `maybeRedirectedSpecifier` is a
  // redirected bare specifier. Supported bare specifiers are either Haste
  // names, package names, or (rarely) non-package modules under node_modules.
  const parsedSpecifier = parseBareSpecifier(
    maybeRedirectedSpecifier ?? specifier,
  );

  if (context.allowHaste) {
    if (parsedSpecifier.isSinglePart) {
      const result = context.resolveHasteModule(parsedSpecifier.firstPart);
      if (result != null) {
        return {type: 'sourceFile', filePath: result};
      }
    }
    if (parsedSpecifier.isValidPackageName) {
      const result = resolveHastePackage(context, parsedSpecifier, platform);
      if (result.type === 'resolved') {
        return result.resolution;
      }
    }
  }

  // parsedSpecifier is now a non-Haste bare specifier.

  // PACKAGE_SELF_RESOLVE: if the origin lives inside a package whose `name`
  // matches the bare specifier and which declares an `exports` field, resolve
  // the request via that package's `exports`. Per Node.js ESM spec section 6.5
  // (https://nodejs.org/api/esm.html#resolution-algorithm-specification).
  if (
    context.unstable_enablePackageExports &&
    closestPackageToOrigin != null &&
    closestPackageToOrigin.packageJson.exports != null &&
    closestPackageToOrigin.packageJson.name === parsedSpecifier.packageName
  ) {
    try {
      const exportsField = closestPackageToOrigin.packageJson.exports;
      const packageExportsResult = resolvePackageTargetFromExports(
        context,
        closestPackageToOrigin.rootPath,
        path.join(
          closestPackageToOrigin.rootPath,
          parsedSpecifier.posixSubpath,
        ),
        // packageRelativePath for the requested subpath, stripping the leading
        // './' so the empty string represents the package root (matching how
        // `getPackageForModule` reports `packageRelativePath`).
        parsedSpecifier.posixSubpath === '.'
          ? ''
          : parsedSpecifier.posixSubpath.slice(2),
        exportsField,
        platform,
      );
      if (packageExportsResult != null) {
        return context.unstable_applyBrowserSpecAfterExports
          ? redirectPackageExportsResolution(
              context,
              packageExportsResult,
              platform,
            )
          : packageExportsResult;
      }
    } catch (e) {
      // NB: Falling back is a departure from the spec, but retained for
      // backwards compatibility. Remove this in a breaking change.
      if (e instanceof PackagePathNotExportedError) {
        context.unstable_logWarning(
          e.message +
            ' Falling back to hierarchical resolution for backwards compatibility.',
        );
      } else if (e instanceof InvalidPackageConfigurationError) {
        context.unstable_logWarning(
          e.message +
            ' Falling back to hierarchical resolution for backwards compatibility.',
        );
      } else {
        throw e;
      }
    }
  }

  const {disableHierarchicalLookup} = context;

  if (!disableHierarchicalLookup) {
    const visited: {[key: string]: ?true, __proto__: null} =
      Object.create(null);
    let next = path.dirname(originModulePath);
    let candidate;
    do {
      candidate = next;
      const nodeModulesPath = candidate.endsWith(path.sep)
        ? candidate + 'node_modules'
        : candidate + path.sep + 'node_modules';

      const resolution = resolveFromNodeModulesPath(
        context,
        parsedSpecifier,
        platform,
        nodeModulesPath,
      );
      if (resolution != null) {
        return resolution;
      }

      visited[nodeModulesPath] = true;
      next = path.dirname(candidate);
    } while (candidate !== next);

    // Fall back to `nodeModulesPaths` after hierarchical lookup, similar to $NODE_PATH
    // This is done separately from the else branch below to save an allocation and check `visited`
    for (let i = 0; i < context.nodeModulesPaths.length; i++) {
      // Skip already checked paths, since this could contain duplicates that we already checked
      if (visited[context.nodeModulesPaths[i]]) {
        continue;
      }
      const resolution = resolveFromNodeModulesPath(
        context,
        parsedSpecifier,
        platform,
        context.nodeModulesPaths[i],
      );
      if (resolution != null) {
        return resolution;
      }
    }
  } else {
    // Only visit `nodeModulesPaths` when hierarchical lookup is disabled
    for (let i = 0; i < context.nodeModulesPaths.length; i++) {
      const resolution = resolveFromNodeModulesPath(
        context,
        parsedSpecifier,
        platform,
        context.nodeModulesPaths[i],
      );
      if (resolution != null) {
        return resolution;
      }
    }
  }

  const {extraNodeModules} = context;
  let extraNodeModulePath: string | void;
  if (extraNodeModules && extraNodeModules[parsedSpecifier.packageName]) {
    const newPackageName = extraNodeModules[parsedSpecifier.packageName];
    extraNodeModulePath = path.join(
      newPackageName,
      parsedSpecifier.posixSubpath,
    );
    const resolution = resolveModuleFromTargetPath(
      context,
      platform,
      path.normalize(newPackageName + path.sep).slice(0, -1),
      extraNodeModulePath,
      false,
    );
    if (resolution != null) {
      return resolution;
    }
  }

  if (schemeError != null) {
    // The specifier is a scheme we don't recognise and every other resolution
    // strategy has been exhausted, so fail with a scheme-specific error.
    throw schemeError;
  }

  throw buildFailedToResolveNameError(
    context,
    extraNodeModulePath != null ? [extraNodeModulePath] : [],
  );
}

function resolveFromNodeModulesPath(
  context: ResolutionContext,
  parsedSpecifier: ParsedBareSpecifier,
  platform: string | null,
  nodeModulesPath: string,
): Resolution | null {
  // Insight: The module can only exist if there is a `node_modules` at
  // this path. Redirections cannot succeed, because we will never look
  // beyond a node_modules path segment for finding the closest
  // package.json. Moreover, if the specifier contains a '/' separator,
  // the first part *must* be a real directory, because it is the
  // shallowest path that can possibly contain a redirecting package.json.
  const mustBeDirectory =
    parsedSpecifier.posixSubpath !== '.' ||
    parsedSpecifier.packageName.length > parsedSpecifier.firstPart.length
      ? nodeModulesPath + path.sep + parsedSpecifier.firstPart
      : nodeModulesPath;
  const lookupResult = context.fileSystemLookup(mustBeDirectory);
  if (!lookupResult.exists || lookupResult.type !== 'd') {
    return null;
  }
  return resolveModuleFromTargetPath(
    context,
    platform,
    nodeModulesPath + path.sep + posixToSystemPath(parsedSpecifier.packageName),
    nodeModulesPath +
      path.sep +
      posixToSystemPath(parsedSpecifier.normalizedSpecifier),
    true,
  );
}

function resolveModuleFromTargetPath(
  context: ResolutionContext,
  platform: string | null,
  /**
   * The directory of the package named by the specifier, which may be a
   * symlink.
   */
  packagePath: string,
  targetPath: string,
  isInNodeModules: boolean,
): Resolution | null {
  const closestToTarget = context.getPackageForModule(targetPath);
  const rootPkg = getRootPackageForExports(
    context,
    packagePath,
    targetPath,
    closestToTarget,
  );
  // As in Node.js, a package in `node_modules` with no `package.json` at its
  // root has no "exports" field.
  const pkg =
    rootPkg ??
    (isInNodeModules && isResolvingExportsFromPackageRoot(context)
      ? null
      : closestToTarget);
  // "browser" spec redirections use the closest package to the target, which
  // may differ from `pkg`, the package whose "exports" field applies. With
  // `unstable_applyBrowserSpecAfterExports`, "exports" resolves the requested
  // subpath first, and `resolvePackage` applies the redirections to the file
  // it resolves to instead.
  const closestPkg =
    context.unstable_applyBrowserSpecAfterExports &&
    context.unstable_enablePackageExports &&
    pkg?.packageJson.exports != null
      ? null
      : closestToTarget;
  const candidate =
    closestPkg == null
      ? targetPath
      : redirectPackageSubpath(
          context,
          targetPath,
          closestPkg,
          closestPkg.packageRelativePath,
        );
  if (candidate === false) {
    return {type: 'empty'};
  }

  // candidate should be absolute here - we assume that redirectPackageSubpath
  // always returns an absolute path when given an absolute path.
  const result = resolvePackage(
    context,
    candidate,
    platform,
    candidate === targetPath
      ? pkg
      : context.unstable_enablePackageExports
        ? getPackageForRedirectedPath(
            context,
            packagePath,
            pkg,
            rootPkg,
            candidate,
          )
        : null,
  );
  if (result.type === 'resolved') {
    return result.resolution;
  }

  return null;
}

function buildFailedToResolveNameError(
  context: ResolutionContext,
  extraPaths: ReadonlyArray<string>,
): FailedToResolveNameError {
  const nodeModulesPaths: string[] = [];

  if (!context.disableHierarchicalLookup) {
    let next = path.dirname(context.originModulePath);
    let candidate;
    do {
      candidate = next;
      const nodeModulesPath = candidate.endsWith(path.sep)
        ? candidate + 'node_modules'
        : candidate + path.sep + 'node_modules';
      nodeModulesPaths.push(nodeModulesPath);
      next = path.dirname(candidate);
    } while (candidate !== next);
  }

  nodeModulesPaths.push(...context.nodeModulesPaths);
  return new FailedToResolveNameError(nodeModulesPaths, extraPaths);
}

function parseBareSpecifier(specifier: string): ParsedBareSpecifier {
  const normalized =
    path.sep === '/' ? specifier : specifier.replaceAll('\\', '/');
  const firstSepIdx = normalized.indexOf('/');
  if (normalized.startsWith('@') && firstSepIdx !== -1) {
    const secondSepIdx = normalized.indexOf('/', firstSepIdx + 1);
    if (secondSepIdx === -1) {
      // @foo/bar (valid scoped, no subpath)
      return {
        isSinglePart: false,
        isValidPackageName: true,
        firstPart: normalized.slice(0, firstSepIdx),
        normalizedSpecifier: normalized,
        packageName: normalized,
        posixSubpath: '.',
      };
    }
    // @foo/bar[/subpath] (valid scoped with subpath)
    return {
      isSinglePart: false,
      isValidPackageName: true,
      firstPart: normalized.slice(0, firstSepIdx),
      normalizedSpecifier: normalized,
      packageName: normalized.slice(0, secondSepIdx),
      posixSubpath: '.' + normalized.slice(secondSepIdx),
    };
  }
  // foo or @foo, no subpath. Valid if doesn't start with '@'.
  if (firstSepIdx === -1) {
    return {
      isSinglePart: true,
      isValidPackageName: !normalized.startsWith('@'),
      firstPart: normalized,
      normalizedSpecifier: normalized,
      packageName: normalized,
      posixSubpath: '.',
    };
  }
  const packageName = normalized.slice(0, firstSepIdx);
  // foo/subpath, valid, not scoped, with subpath
  return {
    isSinglePart: false,
    isValidPackageName: true,
    firstPart: packageName,
    normalizedSpecifier: normalized,
    packageName,
    posixSubpath: '.' + normalized.slice(firstSepIdx),
  };
}

/**
 * Resolve any kind of module path, whether it's a file or a directory.
 * For example we may want to resolve './foobar'. The closest
 * `package.json` may define a redirection for this path, for example
 * `/smth/lib/foobar`, that may be further resolved to
 * `/smth/lib/foobar/index.ios.js`.
 */
function resolveModulePath(
  context: ResolutionContext,
  toModuleName: string,
  platform: string | null,
): Result<Resolution, FileAndDirCandidates> {
  // System-separated absolute path
  const modulePath = path.isAbsolute(toModuleName)
    ? path.sep === '/'
      ? toModuleName
      : toModuleName.replaceAll('/', '\\')
    : path.join(path.dirname(context.originModulePath), toModuleName);
  const redirectedPath = redirectModulePath(context, modulePath);
  if (redirectedPath === false) {
    return resolvedAs({type: 'empty'});
  }

  const dirPath = path.dirname(redirectedPath);
  const fileName = path.basename(redirectedPath);

  const fileResult: ?Result<Resolution, FileCandidates> =
    // require('./foo/') should never resolve to ./foo.js - a trailing slash
    // implies we should resolve as a directory only.
    redirectedPath.endsWith(path.sep)
      ? null
      : resolveFile(context, dirPath, fileName, platform);

  if (fileResult != null && fileResult.type === 'resolved') {
    return fileResult;
  }
  const dirResult = resolvePackageEntryPoint(context, redirectedPath, platform);
  if (dirResult.type === 'resolved') {
    return dirResult;
  }
  return failedFor({
    file: fileResult?.candidates ?? null,
    dir: dirResult.candidates,
  });
}

/**
 * Resolve a specifier as a Haste package.
 */
function resolveHastePackage(
  context: ResolutionContext,
  {
    normalizedSpecifier: moduleName,
    packageName,
    posixSubpath: pathInModule,
  }: ParsedBareSpecifier,
  platform: string | null,
): Result<Resolution, void> {
  const packageJsonPath = context.resolveHastePackage(packageName);
  if (packageJsonPath == null) {
    return failedFor();
  }
  const potentialModulePath = path.join(packageJsonPath, '..', pathInModule);
  let packageForModule = null;
  if (context.unstable_enablePackageExports) {
    const closestToModule = context.getPackageForModule(potentialModulePath);
    packageForModule =
      getRootPackageForExports(
        context,
        path.dirname(packageJsonPath),
        potentialModulePath,
        closestToModule,
      ) ?? closestToModule;
  }
  const result = resolvePackage(
    context,
    potentialModulePath,
    platform,
    packageForModule,
  );
  if (result.type === 'resolved') {
    return result;
  }
  const {candidates} = result;
  const opts = {moduleName, packageName, pathInModule, candidates};
  throw new MissingFileInHastePackageError(opts);
}

class MissingFileInHastePackageError extends Error {
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  candidates: FileAndDirCandidates;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  moduleName: string;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  packageName: string;
  // $FlowFixMe[uninitialized-property] See https://fburl.com/flow-strict-property-init
  pathInModule: string;

  constructor(opts: {
    readonly candidates: FileAndDirCandidates,
    readonly moduleName: string,
    readonly packageName: string,
    readonly pathInModule: string,
  }) {
    super(
      `While resolving module \`${opts.moduleName}\`, ` +
        `the Haste package \`${opts.packageName}\` was found. However the ` +
        `subpath \`${opts.pathInModule}\` could not be found within ` +
        'the package. Indeed, none of these files exist:\n\n' +
        [opts.candidates.file, opts.candidates.dir]
          .filter(Boolean)
          .map(candidates => `  * \`${formatFileCandidates(candidates)}\``)
          .join('\n'),
    );
    // $FlowFixMe[unsafe-object-assign]
    Object.assign(this, opts);
  }
}

/**
 * Resolve a package entry point or subpath target.
 *
 * This should be used when resolving a bare import specifier prefixed with the
 * package name. Use `resolveModulePath` instead to scope to legacy "browser"
 * spec behaviour, which is also applicable to relative and absolute imports.
 */
function resolvePackage(
  context: ResolutionContext,
  /**
   * The absolute path to a file or directory that may be contained within an
   * npm package, e.g. from being joined with `context.extraNodeModules`.
   */
  absoluteCandidatePath: string,
  platform: string | null,
  /**
   * The package whose "exports" field applies to `absoluteCandidatePath`, from
   * `context.getPackageForModule`. Only read when package exports are
   * enabled, so callers may pass `null` otherwise.
   */
  pkg: ?PackageForModule,
): Result<Resolution, FileAndDirCandidates> {
  if (context.unstable_enablePackageExports) {
    const exportsField = pkg?.packageJson.exports;

    if (pkg != null && exportsField != null) {
      try {
        const packageExportsResult = resolvePackageTargetFromExports(
          context,
          pkg.rootPath,
          absoluteCandidatePath,
          pkg.packageRelativePath,
          exportsField,
          platform,
        );

        if (packageExportsResult != null) {
          return resolvedAs(
            context.unstable_applyBrowserSpecAfterExports
              ? redirectPackageExportsResolution(
                  context,
                  packageExportsResult,
                  platform,
                )
              : packageExportsResult,
          );
        }
      } catch (e) {
        if (e instanceof PackagePathNotExportedError) {
          context.unstable_logWarning(
            e.message +
              ' Falling back to file-based resolution. Consider updating the ' +
              'call site or asking the package maintainer(s) to expose this API.',
          );
        } else if (e instanceof InvalidPackageConfigurationError) {
          context.unstable_logWarning(
            e.message + ' Falling back to file-based resolution.',
          );
        } else {
          throw e;
        }
      }
    }
  }

  return resolveModulePath(context, absoluteCandidatePath, platform);
}

/**
 * Get the package at the root of a bare specifier, whose "exports" field
 * applies to `modulePath` per Node.js PACKAGE_RESOLVE. Returns `null` unless
 * `unstable_resolveExportsFromPackageRoot` is enabled, `packagePath` has a
 * `package.json` and `modulePath` is below it. Reuses `closestPkg`, the closest
 * package to `modulePath`, if that is the package at the root.
 */
function getRootPackageForExports(
  context: ResolutionContext,
  packagePath: string,
  modulePath: string,
  closestPkg: ?PackageForModule,
): ?PackageForModule {
  if (!isResolvingExportsFromPackageRoot(context)) {
    return null;
  }
  // As in Node.js, the subpath in `modulePath` is not normalized for a package
  // in `node_modules`.
  if (
    modulePath !== packagePath &&
    !modulePath.startsWith(packagePath + path.sep)
  ) {
    return null;
  }
  const packageRelativePath = modulePath.slice(packagePath.length + 1);
  if (closestPkg?.packageRelativePath === packageRelativePath) {
    return closestPkg;
  }
  // `closestPkg` is the result for `packagePath` itself, and is not its root.
  if (packageRelativePath === '') {
    return null;
  }
  const pkg = context.getPackageForModule(packagePath);
  return pkg == null || pkg.packageRelativePath !== ''
    ? null
    : {...pkg, packageRelativePath};
}

function isResolvingExportsFromPackageRoot(
  context: ResolutionContext,
): boolean {
  return (
    context.unstable_enablePackageExports &&
    context.unstable_resolveExportsFromPackageRoot
  );
}

/**
 * Get the package whose "exports" field applies to the target of a "browser"
 * spec redirection. A target inside the root package's directory and not under
 * a nested `node_modules`, which holds other packages, uses `rootPkg`. It uses
 * nothing if `pkg` is null, because the root has no `package.json`. Any other
 * target uses the closest package to it.
 */
function getPackageForRedirectedPath(
  context: ResolutionContext,
  packagePath: string,
  pkg: ?PackageForModule,
  rootPkg: ?PackageForModule,
  redirectedPath: string,
): ?PackageForModule {
  let rootPath: ?string = rootPkg?.rootPath;
  if (pkg == null) {
    // Redirected paths are real paths, and `packagePath` may be a symlink.
    const lookupResult = context.fileSystemLookup(packagePath);
    rootPath = lookupResult.exists ? lookupResult.realPath : null;
  }
  if (rootPath != null) {
    const packageRelativePath = path.relative(rootPath, redirectedPath);
    const segments = packageRelativePath.split(path.sep);
    if (
      segments[0] !== '..' &&
      !segments.includes('node_modules') &&
      !path.isAbsolute(packageRelativePath)
    ) {
      return rootPkg == null ? null : {...rootPkg, packageRelativePath};
    }
  }
  return context.getPackageForModule(redirectedPath);
}

/**
 * Apply "browser" spec redirections to a file resolved from "exports". These
 * match the resolved file (e.g. "./lib/index.node.js"), not the requested
 * subpath (e.g. "./lib"), and are read from the `package.json` closest to the
 * file. A redirection that does not resolve (e.g. to a missing file) is
 * ignored with a warning, keeping the file resolved from "exports".
 */
function redirectPackageExportsResolution(
  context: ResolutionContext,
  resolution: FileResolution,
  platform: string | null,
): Resolution {
  // Asset resolutions are returned as is. They list the files for each scale
  // (as returned by `context.resolveAsset`) rather than the "exports" target,
  // so there is no single path to match against "browser" spec keys.
  if (resolution.type !== 'sourceFile') {
    return resolution;
  }
  const redirectedPath = redirectModulePath(context, resolution.filePath);
  if (redirectedPath === false) {
    return {type: 'empty'};
  }
  if (redirectedPath === resolution.filePath) {
    return resolution;
  }
  let result: ?Result<Resolution, FileAndDirCandidates> = null;
  try {
    result = resolveModulePath(context, redirectedPath, platform);
  } catch (e) {
    // e.g. a directory whose package.json has a "main" that does not resolve
    if (!(e instanceof InvalidPackageError)) {
      throw e;
    }
  }
  if (result?.type === 'resolved') {
    return result.resolution;
  }
  context.unstable_logWarning(
    new InvalidPackageConfigurationError({
      packagePath:
        context.getPackageForModule(resolution.filePath)?.rootPath ??
        path.dirname(resolution.filePath),
      reason:
        `The file "${resolution.filePath}" resolved from "exports" is ` +
        `redirected to "${redirectedPath}" by the "browser" spec, however ` +
        'this could not be resolved.',
    }).message + ' Falling back to the file resolved from "exports".',
  );
  return resolution;
}

/**
 * Attempt to resolve a module path as an npm package entry point, or resolve as
 * a file if no `package.json` file is present.
 *
 * Implements legacy (non-exports) package resolution behaviour based on the
 * ["browser" field spec](https://github.com/defunctzombie/package-browser-field-spec):
 * - Looks for a "main" entry point based on `context.mainFields`.
 * - Considers any "main" subpaths after expending source and platform-specific
 *     extensions, e.g. `./lib/index` -> `./lib/index.ios.js`.
 * - Falls back to a child `index.js` file, e.g. `./lib` -> `./lib/index.js`.
 */
function resolvePackageEntryPoint(
  context: ResolutionContext,
  packagePath: string,
  platform: string | null,
): Result<Resolution, FileCandidates> {
  const dirLookup = context.fileSystemLookup(packagePath);
  if (dirLookup.exists == false || dirLookup.type !== 'd') {
    return failedFor({
      type: 'sourceFile',
      filePathPrefix: packagePath,
      candidateExts: [],
    });
  }

  const packageJsonPath = path.join(packagePath, 'package.json');

  const packageJsonLookup = context.fileSystemLookup(packageJsonPath);
  if (!packageJsonLookup.exists || packageJsonLookup.type !== 'f') {
    return resolveFile(context, packagePath, 'index', platform);
  }

  const packageInfo = {
    rootPath: path.dirname(packageJsonPath),
    packageJson: context.getPackage(packageJsonPath) ?? {},
  };

  const mainModulePath = path.join(
    packageInfo.rootPath,
    getPackageEntryPoint(context, packageInfo, platform),
  );

  const fileResult = resolveFile(
    context,
    path.dirname(mainModulePath),
    path.basename(mainModulePath),
    platform,
  );

  if (fileResult.type === 'resolved') {
    return fileResult;
  }

  // Fallback: Attempt to resolve any file at <subpath>/index.js
  const indexResult = resolveFile(context, mainModulePath, 'index', platform);

  if (indexResult.type !== 'resolved') {
    throw new InvalidPackageError({
      packageJsonPath,
      mainModulePath,
      fileCandidates: fileResult.candidates,
      indexCandidates: indexResult.candidates,
    });
  }

  return indexResult;
}

/**
 * Given a file name for a particular directory, return a resolution result
 * depending on whether or not we found the corresponding module as a file. For
 * example, we might ask for `foo.png`, that resolves to
 * `['/js/beep/foo.ios.png']`. Or we may ask for `boop`, that resolves to
 * `/js/boop.android.ts`. On the other hand this function does not resolve
 * directory-based module names: for example `boop` will not resolve to
 * `/js/boop/index.js` (see `_loadAsDir` for that).
 */
function resolveFile(
  context: ResolutionContext,
  dirPath: string,
  fileName: string,
  platform: string | null,
): Result<Resolution, FileCandidates> {
  if (isAssetFile(fileName, context.assetExts)) {
    const assetResolutions = resolveAsset(
      context,
      path.join(dirPath, fileName),
    );

    if (assetResolutions == null) {
      return failedFor({type: 'asset', name: fileName});
    }

    return resolvedAs(assetResolutions);
  }

  const candidateExts: Array<string> = [];
  const filePathPrefix = path.join(dirPath, fileName);
  const sfContext = {
    ...context,
    candidateExts,
    filePathPrefix,
    candidatePackageScope: getCandidatePackageScope(context, dirPath, fileName),
  };
  const sourceFileResolution = resolveSourceFile(sfContext, platform);
  if (sourceFileResolution != null) {
    if (typeof sourceFileResolution === 'string') {
      return resolvedAs({type: 'sourceFile', filePath: sourceFileResolution});
    }
    return resolvedAs(sourceFileResolution);
  }
  return failedFor({type: 'sourceFile', filePathPrefix, candidateExts});
}

type SourceFileContext = Readonly<{
  ...ResolutionContext,
  candidateExts: Array<string>,
  filePathPrefix: string,
  // The package scope of all candidates, with `packageRelativePath` that of
  // `filePathPrefix`, or null if they have none.
  candidatePackageScope: ?PackageForModule,
}>;

// Either a full path, or a restricted subset of Resolution.
type SourceFileResolution = ?string | Readonly<{type: 'empty'}>;

/**
 * A particular 'base path' can resolve to a number of possibilities depending
 * on the context. For example `foo/bar` could resolve to `foo/bar.ios.js`, or
 * to `foo/bar.js`. If can also resolve to the bare path `foo/bar` itself, as
 * supported by Node.js resolution. On the other hand it doesn't support
 * `foo/bar.ios`, for historical reasons.
 *
 * Return the full path of the resolved module, `null` if no resolution could
 * be found, or `{type: 'empty'}` if redirected to an empty module.
 */
function resolveSourceFile(
  context: SourceFileContext,
  platform: ?string,
): SourceFileResolution {
  let filePath = resolveSourceFileForAllExts(context, '');
  if (filePath) {
    return filePath;
  }
  const {sourceExts} = context;
  for (let i = 0; i < sourceExts.length; i++) {
    const ext = `.${sourceExts[i]}`;
    filePath = resolveSourceFileForAllExts(context, ext, platform);
    if (filePath != null) {
      return filePath;
    }
  }
  return null;
}

/**
 * For a particular extension, ex. `js`, we want to try a few possibilities,
 * such as `foo.ios.js`, `foo.native.js`, and of course `foo.js`. Return the
 * full path of the resolved module, `null` if no resolution could be found, or
 * `{type: 'empty'}` if redirected to an empty module.
 */
function resolveSourceFileForAllExts(
  context: SourceFileContext,
  sourceExt: string,
  platform: ?string,
): SourceFileResolution {
  if (platform != null) {
    const ext = `.${platform}${sourceExt}`;
    const filePath = resolveSourceFileForExt(context, ext);
    if (filePath) {
      return filePath;
    }
  }
  if (context.preferNativePlatform && sourceExt !== '') {
    const filePath = resolveSourceFileForExt(context, `.native${sourceExt}`);
    if (filePath) {
      return filePath;
    }
  }
  const filePath = resolveSourceFileForExt(context, sourceExt);
  return filePath;
}

/**
 * We try to resolve a single possible extension. If it doesn't exist, then
 * we make sure to add the extension to a list of candidates for reporting.
 */
function resolveSourceFileForExt(
  context: SourceFileContext,
  extension: string,
): SourceFileResolution {
  const filePath = `${context.filePathPrefix}${extension}`;
  let lookupResult = context.fileSystemLookup(filePath);
  // Any redirections for the bare path have already happened
  if (extension !== '') {
    const {candidatePackageScope} = context;
    const redirectedPath =
      lookupResult.exists && lookupResult.type === 'd'
        ? // A directory may be a package root, i.e. its own package scope
          redirectModulePath(context, filePath)
        : candidatePackageScope != null
          ? redirectPackageSubpath(
              context,
              filePath,
              candidatePackageScope,
              candidatePackageScope.packageRelativePath + extension,
            )
          : filePath;
    if (redirectedPath === false) {
      return {type: 'empty'};
    }
    if (redirectedPath !== filePath) {
      lookupResult = context.fileSystemLookup(redirectedPath);
    }
  }
  if (lookupResult.exists && lookupResult.type === 'f') {
    return lookupResult.realPath;
  }
  context.candidateExts.push(extension);
  return null;
}

// Stands in for every file in a directory when looking up their package scope.
// Edge case: if `package.json` is itself a directory that is a package root,
// we append `_` and try again, up to MAX_ANY_FILE_NAME_ATTEMPTS names.
const ANY_FILE_NAME = 'package.json';
const MAX_ANY_FILE_NAME_ATTEMPTS = 3;

/**
 * The package scope shared by the candidates `fileName` + extension in
 * `dirPath`, with `packageRelativePath` that of `fileName`.
 *
 * Note that this can differ from the scope of `dirPath` itself, or of a
 * directory named `fileName` - a package root is its own scope, and files
 * directly in `node_modules` have none.
 */
function getCandidatePackageScope(
  context: ResolutionContext,
  dirPath: string,
  fileName: string,
): ?PackageForModule {
  const dirPrefix = dirPath.endsWith(path.sep) ? dirPath : dirPath + path.sep;
  let name = ANY_FILE_NAME;
  for (let attempt = 1; ; attempt++) {
    const modulePath = dirPrefix + name;
    const pkg = context.getPackageForModule(modulePath);
    if (pkg == null) {
      return null;
    }
    const {packageRelativePath} = pkg;
    const dirRelativeLength = packageRelativePath.length - name.length;
    if (
      packageRelativePath.endsWith(name) &&
      (dirRelativeLength === 0 ||
        packageRelativePath[dirRelativeLength - 1] === path.sep)
    ) {
      return {
        ...pkg,
        packageRelativePath:
          packageRelativePath.slice(0, dirRelativeLength) + fileName,
      };
    }
    // Otherwise this is the scope of something other than the files here,
    // usually a package root named `name`.
    if (attempt === MAX_ANY_FILE_NAME_ATTEMPTS) {
      throw new Error(
        `getPackageForModule(${JSON.stringify(modulePath)}) returned ` +
          `packageRelativePath ${JSON.stringify(packageRelativePath)}, ` +
          `which should end in ${JSON.stringify(name)}.`,
      );
    }
    name += '_';
  }
}

function isRelativeImport(filePath: string) {
  return /^[.][.]?(?:[/]|$)/.test(filePath);
}

function isSubpathImport(filePath: string) {
  return filePath.startsWith('#');
}

/**
 * Whether an error is one of metro-resolver's own resolution failures, which
 * carry structured detail that callers rely on for diagnostics.
 */
function isResolutionError(error: unknown): boolean {
  return (
    error instanceof FailedToResolveNameError ||
    error instanceof FailedToResolvePathError ||
    error instanceof FailedToResolveUnsupportedError ||
    error instanceof InvalidPackageConfigurationError ||
    error instanceof InvalidPackageError ||
    error instanceof PackageImportNotResolvedError ||
    error instanceof PackagePathNotExportedError
  );
}

function resolvedAs<TResolution, TCandidates>(
  resolution: TResolution,
): Result<TResolution, TCandidates> {
  return {type: 'resolved', resolution};
}

function failedFor<TResolution, TCandidates>(
  candidates: TCandidates,
): Result<TResolution, TCandidates> {
  return {type: 'failed', candidates};
}
