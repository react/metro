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

import fs from 'node:fs';

/**
 * Whether Watchman can sync with the disk before it answers. It does so by
 * writing a file into the watch root, and stops watching a root where that
 * fails, so it mustn't be asked to sync a read-only one.
 */
export default function canWatchmanSync(watchRoot: string): boolean {
  try {
    fs.accessSync(watchRoot, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
