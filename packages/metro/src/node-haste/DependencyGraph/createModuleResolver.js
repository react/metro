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
  LookupObservations,
  ResolutionObservations,
} from '../../DeltaBundler/types';
import type {PackageCache} from '../PackageCache';
import type {ConfigT} from 'metro-config';
import type {FileSystem, HasteMap} from 'metro-file-map';
import type {FileSystemLookup} from 'metro-resolver';

import getSchemeResolvers from '../../lib/getSchemeResolvers';
import memoizeObserved from './memoizeObserved';
import {ModuleResolver} from './ModuleResolution';
import path from 'node:path';

export type CreateModuleResolverOptions = Readonly<{
  config: ConfigT,
  fileSystem: FileSystem,
  hasteMap: ?HasteMap,
  packageCache: PackageCache,
}>;

export default function createModuleResolver({
  config,
  fileSystem,
  hasteMap,
  packageCache,
}: CreateModuleResolverOptions): ModuleResolver {
  // A module resolver is created again for every change event, so lookups are
  // remembered only until the next one, just as `ResolutionCache` gives out a
  // held resolution only until then.
  const fileSystemLookup = memoizeObserved(
    (
      filePath: string,
      observations: ?LookupObservations,
    ): ReturnType<FileSystemLookup> => {
      const result = fileSystem.lookup(filePath, observations);
      if (result.exists) {
        return {
          exists: true,
          realPath: result.realPath,
          type: result.type,
        };
      }
      return {exists: false};
    },
  );

  return new ModuleResolver({
    assetExts: new Set(config.resolver.assetExts),
    disableHierarchicalLookup: config.resolver.disableHierarchicalLookup,
    emptyModulePath: config.resolver.emptyModulePath,
    extraNodeModules: config.resolver.extraNodeModules,
    fileSystemLookup,
    fileSystemPathType: (absolutePath: string) => {
      // A regular file or a symlink, without following it
      const stats = fileSystem.linkStats(absolutePath);
      if (stats != null) {
        return stats.fileType;
      }
      const result = fileSystem.lookup(absolutePath);
      return result.exists && result.type === 'd' ? 'd' : null;
    },
    // Mirrors which files `HastePlugin` gives a name
    isHasteEnabled:
      config.resolver.enableGlobalPackages ||
      config.resolver.hasteImplModulePath != null,
    getHasteModulePath: (name, platform) =>
      hasteMap?.getModule(name, platform, true),
    getHastePackagePath: (name, platform) =>
      hasteMap?.getPackage(name, platform, true),
    getPackage: memoizeObserved(
      (packageJsonPath: string, observations: ?LookupObservations) => {
        let filePath = packageJsonPath;
        if (config.resolver.unstable_incrementalResolution) {
          // Read through the file map, so that a manifest outside it is treated
          // as missing, and what was read is observed.
          const result = fileSystem.lookup(packageJsonPath, observations);
          if (!result.exists || result.type !== 'f') {
            return null;
          }
          observations?.content.add(result.canonicalPath);
          filePath = result.realPath;
        }
        try {
          return packageCache.getPackage(filePath).packageJson ?? null;
        } catch {
          // Non-existence or malformed JSON, we treat both as non-existent
          return null;
        }
      },
    ),
    getPackageForModule: memoizeObserved(
      (absolutePath: string, observations: ?LookupObservations) =>
        packageCache.getPackageForModule(absolutePath, observations),
    ),
    mainFields: config.resolver.resolverMainFields,
    nodeModulesPaths: config.resolver.nodeModulesPaths,
    preferNativePlatform: true,
    projectRoot: config.projectRoot,
    reporter: config.reporter,
    resolveAsset: (
      dirPath: string,
      assetName: string,
      extension: string,
      observations?: ?ResolutionObservations,
    ) => {
      const basePath = dirPath + path.sep + assetName;
      const assets = [
        basePath + extension,
        ...config.resolver.assetResolutions.map(
          resolution => basePath + '@' + resolution + 'x' + extension,
        ),
      ]
        .map(assetPath => {
          const result = fileSystemLookup(assetPath, observations);
          // A directory such as `node_modules/lodash.zip` is not an asset, and
          // must fall through to directory (package) resolution.
          return result.exists && result.type === 'f' ? result.realPath : null;
        })
        .filter(Boolean);

      return assets.length ? assets : null;
    },
    resolveRequest: config.resolver.resolveRequest,
    schemeResolvers: {
      ...getSchemeResolvers(),
      ...config.resolver.schemeResolvers,
    },
    sourceExts: config.resolver.sourceExts,
    unstable_allowVirtualModules: config.resolver.unstable_allowVirtualModules,
    unstable_applyBrowserSpecAfterExports:
      config.resolver.unstable_applyBrowserSpecAfterExports,
    unstable_conditionNames: config.resolver.unstable_conditionNames,
    unstable_conditionsByPlatform:
      config.resolver.unstable_conditionsByPlatform,
    unstable_enablePackageExports:
      config.resolver.unstable_enablePackageExports,
    unstable_resolveExportsFromPackageRoot:
      config.resolver.unstable_resolveExportsFromPackageRoot,
  });
}
