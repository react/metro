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

/**
 * Originally vendored from
 * https://github.com/amasad/sane/blob/64ff3a870c42e84f744086884bf55a4f9c22d376/src/common.js
 */

import type {
  ChangeEventMetadata,
  WatcherIncludedFiles,
  WatchmanClockSpec,
} from '../flow-types';
import type {Stats} from 'node:fs';

import hasIncludedExtension from '../lib/hasIncludedExtension';
import fs from 'node:fs';
import {platform} from 'node:os';
import path from 'node:path';

/**
 * Constants
 */
export const DELETE_EVENT = 'delete';
export const TOUCH_EVENT = 'touch';
export const RECRAWL_EVENT = 'recrawl';
export const LOST_EVENT = 'lost';
export const ALL_EVENT = 'all';

export type WatcherOptions = Readonly<{
  // Clocks captured by the crawl, keyed by absolute Watchman watch root.
  // Only consumed by WatchmanWatcher, which subscribes `since` the clock for
  // its root rather than a fresh one, so that changes made while the crawl
  // result is applied and persisted are not missed.
  clocks?: ?Map<string, WatchmanClockSpec>,
  // FallbackWatcher only: watch only the root on start, and the rest as the
  // crawl reports it (see getCrawlWatcher), instead of walking.
  crawlFed?: boolean,
  included: ?WatcherIncludedFiles,
  ignored: ?RegExp,
  watchmanDeferStates: ReadonlyArray<string>,
  watchman?: unknown,
  watchmanPath?: string,
}>;

/**
 * Whether a watcher should report a change at the given relative path. Only
 * regular files are checked against `included`, and every file is included
 * when it is null.
 */
/**
 * Whether an error means a system or process limit on watches or open files
 * has been reached. Watching again can't help, so these aren't recoverable.
 */
export function isWatchLimitError(error: unknown): boolean {
  if (error == null || typeof error !== 'object') {
    return false;
  }
  const {code} = error;
  return code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE';
}

export function isIncluded(
  type: ?('f' | 'l' | 'd'),
  included: ?WatcherIncludedFiles,
  relativePath: string,
): boolean {
  if (included == null || type !== 'f') {
    return true;
  }
  const basename = path.basename(relativePath);
  return (
    hasIncludedExtension(included.extensions, basename) ||
    included.basenames.has(basename) ||
    included.basenamePrefixes.some(prefix => basename.startsWith(prefix)) ||
    included.paths.has(relativePath)
  );
}

/**
 * Whether the given filePath matches the given RegExp, after converting
 * (on Windows only) system separators to posix separators.
 *
 * Conversion to posix is for backwards compatibility with the previous
 * anymatch matcher, which normalises all inputs[1]. This may not be consistent
 * with other parts of metro-file-map.
 *
 * [1]: https://github.com/micromatch/anymatch/blob/3.1.1/index.js#L50
 */
export const posixPathMatchesPattern: (
  pattern: RegExp,
  filePath: string,
) => boolean =
  path.sep === '/'
    ? (pattern, filePath) => pattern.test(filePath)
    : (pattern, filePath) => pattern.test(filePath.replaceAll(path.sep, '/'));

export function typeFromStat(stat: Stats): ?ChangeEventMetadata['type'] {
  // Note: These tests are not mutually exclusive - a symlink passes isFile
  if (stat.isSymbolicLink()) {
    return 'l';
  }
  if (stat.isDirectory()) {
    return 'd';
  }
  if (stat.isFile()) {
    return 'f'; // "Regular" file
  }
  return null;
}

/**
 * Expand a Windows watch root that may contain 8.3 short names, such as
 * `C:\Users\RUNNER~1`, to its long form for `fs.watch`.
 *
 * libuv 1.52 resolves each changed path to its long form and expects it to
 * start with the watch path, which it doesn't under a short-name root. Node
 * 24.16-24.20 and 26.0-26.7 abort on the failed assertion
 * (https://github.com/libuv/libuv/issues/5010). Node 24.21+ and 26.8+ fall back
 * to the name ReadDirectoryChangesW reports, which is the 8.3 alias for a file
 * written through it (e.g. `A-LONG~1.JS`). That name fails the extension check,
 * so the change is missed.
 */
export function getWatchRoot(root: string): string {
  if (platform() === 'win32' && root.includes('~')) {
    try {
      // The non-native realpath implementation preserves 8.3 short names.
      return fs.realpathSync.native(root);
    } catch {
      // Preserve fs.watch's existing handling of inaccessible roots.
    }
  }
  return root;
}
