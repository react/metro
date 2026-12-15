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

import path from 'node:path';

/**
 * The encoded URL pathname, starting with `/`, at which the server serves the
 * file at `filePath`. It includes the file extension, so that the server
 * resolves it to this exact file and not to a sibling found through
 * `sourceExts` (e.g. `index.js` instead of `index.cjs`).
 */
export default function getFileUrlPathname(
  filePath: string,
  {
    serverRoot,
    unstable_getUrlPathname,
  }: Readonly<{
    serverRoot: string,
    unstable_getUrlPathname?: (absolutePath: string) => string,
    ...
  }>,
): string {
  const relativePath = path.relative(serverRoot, filePath);
  // URL parsing removes leading `..` segments, so a relative path can't address
  // a file outside the server root.
  if (unstable_getUrlPathname != null && isOutsideRoot(relativePath)) {
    return unstable_getUrlPathname(filePath);
  }
  // The server splits the pathname on `/` and decodes each segment.
  return '/' + relativePath.split(path.sep).map(encodeURIComponent).join('/');
}

function isOutsideRoot(relativePath: string): boolean {
  return (
    relativePath === '..' ||
    relativePath.startsWith('..' + path.sep) ||
    // On Windows, the relative path to a file on another drive is absolute.
    path.isAbsolute(relativePath)
  );
}
