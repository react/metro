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
 * The path of `filePath` relative to `root`, if it is within `root` and is not
 * `root` itself, or null. Both are absolute, in system separators.
 */
export default function relativePathWithin(
  root: string,
  filePath: string,
): ?string {
  const relativePath = path.relative(root, filePath);
  if (
    relativePath === '' ||
    relativePath === '..' ||
    relativePath.startsWith('..' + path.sep) ||
    // On Windows, a path on another drive is not relative to the root.
    path.isAbsolute(relativePath)
  ) {
    return null;
  }
  return relativePath;
}
