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

// $FlowFixMe[untyped-import]
import util from 'source-map/lib/util';

const WINDOWS_DRIVE_PATH = /^[a-z]:[\\/]/i;

/**
 * Normalizes a source, i.e. "./foo.js" to "foo.js", and resolves it against the
 * map's `sourceRoot`, if any. As in source-map@0.5.6's `SourceMapConsumer`, an
 * absolute path or URL is not prefixed with `sourceRoot`.
 */
export default function normalizeSourcePath(
  sourceInput: string,
  map: {readonly sourceRoot?: ?string, ...},
): string {
  const {sourceRoot} = map;
  const source = util.normalize(String(sourceInput));
  // `util.join` handles POSIX paths and URLs, but not Windows drives.
  return sourceRoot == null || WINDOWS_DRIVE_PATH.test(source)
    ? source
    : util.join(sourceRoot, source);
}
