/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

import * as path from 'node:path';

/**
 * The path of `filePath` relative to `root`, if it is below `root` as spelled
 * once both are resolved, or null. Both are absolute, in system separators.
 * Unlike `path.relative`, this is case-sensitive on every platform, as
 * root-relative paths are.
 */
export default function relativePathWithin(
  root: string,
  filePath: string,
): ?string {
  const resolvedRoot = path.resolve(root);
  const prefix = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : resolvedRoot + path.sep;
  const resolvedPath = path.resolve(filePath);
  return resolvedPath.length > prefix.length && resolvedPath.startsWith(prefix)
    ? resolvedPath.slice(prefix.length)
    : null;
}
