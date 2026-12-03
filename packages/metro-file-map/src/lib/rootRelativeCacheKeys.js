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

import type {BuildParameters} from '../flow-types';

import normalizePathSeparatorsToPosix from './normalizePathSeparatorsToPosix';
import {RootPathUtils} from './RootPathUtils';
import {createHash} from 'node:crypto';

export default function rootRelativeCacheKeys(
  buildParameters: BuildParameters,
): {
  rootDirHash: string,
  relativeConfigHash: string,
} {
  const {rootDir, plugins, additionalFiles, ...otherParameters} =
    buildParameters;
  const rootDirHash = createHash('md5')
    .update(normalizePathSeparatorsToPosix(rootDir))
    .digest('hex');
  const pathUtils = new RootPathUtils(rootDir);

  const cacheComponents = Object.keys(otherParameters)
    .sort()
    .map(key => {
      switch (key) {
        case 'roots':
          return buildParameters[key].map(root =>
            normalizePathSeparatorsToPosix(pathUtils.absoluteToNormal(root)),
          );
        case 'cacheBreaker':
        case 'extensions':
        case 'computeSha1':
        case 'enableSymlinks':
        case 'retainAllFiles':
          return buildParameters[key] ?? null;
        case 'ignorePattern':
          return buildParameters[key].toString();
        default:
          key as empty;
          throw new Error('Unrecognised key in build parameters: ' + key);
      }
    });

  for (const plugin of plugins) {
    cacheComponents.push(plugin.getCacheKey());
  }

  // Only when non-empty, so that the key is the same without additionalFiles
  // as with none.
  if (additionalFiles != null && additionalFiles.length > 0) {
    cacheComponents.push(
      additionalFiles
        .map(filePath =>
          normalizePathSeparatorsToPosix(pathUtils.absoluteToNormal(filePath)),
        )
        .sort(),
    );
  }

  // JSON.stringify is stable here because we only deal in (nested) arrays of
  // primitives. Use a different approach if this is expanded to include
  // objects/Sets/Maps, etc.
  const relativeConfigHash = createHash('md5')
    .update(JSON.stringify(cacheComponents))
    .digest('hex');

  return {
    rootDirHash,
    relativeConfigHash,
  };
}
