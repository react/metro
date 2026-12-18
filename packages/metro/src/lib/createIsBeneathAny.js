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

import path from 'node:path';

/**
 * Creates a test of whether a path is beneath any of `dirPaths`, which takes
 * time bounded by the path's depth, however many `dirPaths` there are.
 */
export default function createIsBeneathAny(
  dirPaths: ReadonlySet<string>,
): (canonicalPath: string) => boolean {
  // Only a separator at one of these positions can follow one of `dirPaths`.
  const lengths = new Set<number>();
  for (const dirPath of dirPaths) {
    lengths.add(dirPath.length);
  }
  const minLength = Math.min(...lengths);
  const maxLength = Math.max(...lengths);
  return canonicalPath => {
    for (
      let idx = canonicalPath.indexOf(path.sep, minLength);
      idx !== -1 && idx <= maxLength;
      idx = canonicalPath.indexOf(path.sep, idx + 1)
    ) {
      if (lengths.has(idx) && dirPaths.has(canonicalPath.slice(0, idx))) {
        return true;
      }
    }
    return false;
  };
}
