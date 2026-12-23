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

import {encodePathForUrl, isPathInsideRoot} from '../../../lib/pathUtils';
import path from 'node:path';

/**
 * The encoded URL pathname at which the server serves the file at `filePath`.
 * It includes the file extension, so that the server doesn't resolve it to a
 * sibling found through `sourceExts` (e.g. `index.js` instead of `index.cjs`).
 */
export default function getFileUrlPathname(
  filePath: string,
  serverRoot: string,
  unstable_getUrlPathname?: (absolutePath: string) => string,
): string {
  const relativePath = path.relative(serverRoot, filePath);
  return unstable_getUrlPathname == null || isPathInsideRoot(relativePath)
    ? '/' + encodePathForUrl(relativePath)
    : unstable_getUrlPathname(filePath);
}
