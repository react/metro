/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

import * as path from 'node:path';

export const normalizePathSeparatorsToPosix: (filePath: string) => string =
  path.sep === '/'
    ? filePath => filePath
    : filePath => filePath.replaceAll('\\', '/');

/**
 * Percent-encode a path for use in a URL pathname. The server splits the
 * pathname on `/` and decodes each segment.
 */
export function encodePathForUrl(filePath: string): string {
  return filePath
    .split(path.sep)
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/**
 * Whether a path returned by `path.relative(root, filePath)` is inside `root`.
 */
export function isPathInsideRoot(relativePath: string): boolean {
  return (
    relativePath !== '..' &&
    !relativePath.startsWith('..' + path.sep) &&
    // On Windows, the relative path to a file on another drive is absolute.
    !path.isAbsolute(relativePath)
  );
}
