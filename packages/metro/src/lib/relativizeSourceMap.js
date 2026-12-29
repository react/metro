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

import type {MixedSourceMap} from 'metro-source-map';

import {normalizePathSeparatorsToPosix} from './pathUtils';
import path from 'node:path';

/**
 * Rewrites the absolute file paths in a source map's `sources` to be relative
 * to `sourcesRoot`, with POSIX separators. Other sources (e.g. URLs, virtual
 * module paths and `__prelude__`) and sources with no relative path from
 * `sourcesRoot` (i.e. on another Windows drive) are left as they are.
 */
export default function relativizeSourceMapInline(
  sourceMap: MixedSourceMap,
  sourcesRoot: string,
): void {
  // eslint-disable-next-line lint/strictly-null
  if (sourceMap.mappings === undefined) {
    for (let i = 0; i < sourceMap.sections.length; i++) {
      relativizeSourceMapInline(sourceMap.sections[i].map, sourcesRoot);
    }
  } else {
    for (let i = 0; i < sourceMap.sources.length; i++) {
      sourceMap.sources[i] = relativizeSource(
        sourceMap.sources[i],
        sourcesRoot,
      );
    }
  }
}

function relativizeSource(source: string, sourcesRoot: string): string {
  // A source may be null in a source map parsed from JSON.
  if (typeof source !== 'string' || !path.isAbsolute(source)) {
    return source;
  }
  const relativePath = path.relative(sourcesRoot, source);
  return path.isAbsolute(relativePath)
    ? source
    : normalizePathSeparatorsToPosix(relativePath);
}
