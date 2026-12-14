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

import type {CrawlerOptions, CrawlResult, FileData} from '../../flow-types';

import H from '../../constants';
import hasIncludedExtension from '../../lib/hasIncludedExtension';
import {ResourceLimitError, getResourceLimit} from '../../lib/resourceLimits';
import {RootPathUtils, joinNormalPath} from '../../lib/RootPathUtils';
import fs from 'node:fs';
import * as path from 'node:path';

/**
 * Watches a root as the crawl lists it, instead of walking it itself.
 */
export type CrawlWatcher = Readonly<{
  // Called with each directory just before it is listed, so that it can be
  // watched first.
  onDirectory: (absolutePath: string) => void,
  // Called with each directory the crawl skips as ignored, which the watcher
  // may still need to watch. The crawl waits for the returned promise.
  onSkippedDirectory: (absolutePath: string) => Promise<void>,
  // Called with each symlink found, whether or not the crawl includes it.
  onSymlink: (absolutePath: string) => void,
}>;

async function find(
  options: CrawlerOptions,
  watchers: ?ReadonlyArray<?CrawlWatcher>,
): Promise<FileData> {
  const {
    additionalBasenames = [],
    additionalFiles = [],
    console,
    extensions,
    ignore,
    includeSymlinks,
    rootDir,
    roots,
    subpath,
  } = options;
  // A recrawl while watching diffs against the live file system, whose
  // consumers (e.g. a package.json cache) may hold contents read without a
  // stat, so it stats every file.
  const statRegularFiles = subpath != null;
  const skippedDirectoryWalks: Array<Promise<void>> = [];
  const result: FileData = new Map();
  const pathUtils = new RootPathUtils(rootDir);
  const exts = new Set(extensions);
  const additionalFileSet = new Set(additionalFiles);
  const additionalBasenameSet = new Set(additionalBasenames);

  await new Promise<void>((resolve, reject) => {
    let activeCalls = 0;
    const resolveIfDone = () => {
      if (activeCalls === 0) {
        resolve();
      }
    };

    // `dirPrefix` is `directory` with a trailing separator, which only a root
    // may already have (a filesystem root, '/' or 'C:\\').
    function search(
      directory: string,
      dirPrefix: string,
      dirNormal: string,
      isWithinRoot: boolean,
      watcher: ?CrawlWatcher,
    ): void {
      activeCalls++;
      watcher?.onDirectory(directory);
      fs.readdir(directory, {withFileTypes: true}, (err, entries) => {
        activeCalls--;
        if (err) {
          // Skipping a directory that can't be read for lack of resources
          // would leave out files that could be read at another time.
          const limit = getResourceLimit(err);
          if (limit != null) {
            reject(
              new ResourceLimitError(
                `metro-file-map: Failed to read ${directory}`,
                err,
                limit,
              ),
            );
            return;
          }
          console.warn(
            `Error "${err.code ?? err.message}" reading contents of "${directory}", skipping. Add this directory to your ignore list to exclude it.`,
          );
        } else {
          for (const entry of entries) {
            const name = entry.name.toString();
            const file = dirPrefix + name;

            const isSymbolicLink = entry.isSymbolicLink();
            if (isSymbolicLink) {
              watcher?.onSymlink(file);
            }
            if (ignore(file)) {
              if (watcher != null && entry.isDirectory()) {
                skippedDirectoryWalks.push(watcher.onSkippedDirectory(file));
              }
              continue;
            }
            if (!includeSymlinks && isSymbolicLink) {
              continue;
            }

            // Within rootDir, a child's normal path is its parent's plus its
            // name. Outside rootDir, normal paths begin with '..' and can
            // collapse into rootDir, so derive them with absoluteToNormal
            // until the walk enters rootDir itself.
            const childNormal = !isWithinRoot
              ? pathUtils.absoluteToNormal(file)
              : joinNormalPath(dirNormal, name);

            if (entry.isDirectory()) {
              search(
                file,
                file + path.sep,
                childNormal,
                isWithinRoot || childNormal === '',
                watcher,
              );
              continue;
            }

            if (
              !isSymbolicLink &&
              !hasIncludedExtension(exts, name) &&
              (additionalBasenameSet.size === 0 ||
                !additionalBasenameSet.has(name)) &&
              // Checking the size first avoids hashing every excluded path.
              (additionalFileSet.size === 0 || !additionalFileSet.has(file))
            ) {
              continue;
            }

            if (!isSymbolicLink && !statRegularFiles) {
              // Not stat'd (see `FileMetadata`). Those that were stat'd before
              // are stat'd once the difference is known, by
              // `dropUnmodifiedFiles`.
              result.set(childNormal, [null, null, 0, null, 0]);
              continue;
            }

            activeCalls++;
            fs.lstat(file, (err, stat) => {
              activeCalls--;

              if (!err && stat) {
                result.set(childNormal, [
                  stat.mtime.getTime(),
                  stat.size,
                  0,
                  null,
                  isSymbolicLink ? 1 : 0,
                ]);
              }
              resolveIfDone();
            });
          }
        }
        resolveIfDone();
      });
    }

    for (const [rootIndex, givenRoot] of roots.entries()) {
      // Paths are built by concatenation, so the root must be normalised.
      const root = path.resolve(givenRoot);
      const rootNormal = pathUtils.absoluteToNormal(root);
      const isWithinRoot =
        rootNormal !== '..' && !rootNormal.startsWith('..' + path.sep);
      search(
        root,
        root.endsWith(path.sep) ? root : root + path.sep,
        rootNormal,
        isWithinRoot,
        watchers?.[rootIndex],
      );
    }
    // Resolve now if there were no roots to search.
    resolveIfDone();
  });
  await Promise.all(skippedDirectoryWalks);
  return result;
}

export default async function nodeCrawl(
  options: CrawlerOptions,
  // If given, a watcher for each of `options.roots`, in order.
  watchers?: ?ReadonlyArray<?CrawlWatcher>,
): Promise<CrawlResult> {
  const {abortSignal, perfLogger, previousState, subpath} = options;

  abortSignal?.throwIfAborted();

  perfLogger?.point('nodeCrawl_start');

  const fileData = await find(options, watchers);

  abortSignal?.throwIfAborted();

  const {changedFiles, removedFiles, filesToStat} =
    previousState.fileSystem.getDifference(fileData, {subpath});
  await dropUnmodifiedFiles(options.rootDir, changedFiles, filesToStat);

  perfLogger?.point('nodeCrawl_end');
  return {changedFiles, removedFiles};
}

/**
 * Changed files crawled without a stat that were stat'd before may have data
 * derived from what they held then. Stat those, drop any whose mtime matches,
 * and record the stats of the rest.
 */
async function dropUnmodifiedFiles(
  rootDir: string,
  changedFiles: FileData,
  // Each with the mtime it had before
  filesToStat: ReadonlyMap<string, number>,
): Promise<void> {
  // None if the previous file map is empty, as on a cold start
  if (filesToStat.size === 0) {
    return;
  }
  const pathUtils = new RootPathUtils(rootDir);
  const stats: Array<Promise<void>> = [];
  for (const [normalPath, metadata] of changedFiles) {
    const modifiedTime = filesToStat.get(normalPath);
    if (modifiedTime == null) {
      continue;
    }
    stats.push(
      new Promise(resolve => {
        fs.lstat(pathUtils.normalToAbsolute(normalPath), (err, stat) => {
          if (!err && stat) {
            const mtime = stat.mtime.getTime();
            if (mtime === modifiedTime) {
              changedFiles.delete(normalPath);
            } else {
              metadata[H.MTIME] = mtime;
              metadata[H.SIZE] = stat.size;
            }
          }
          // Otherwise deleted since it was crawled, which processing will
          // discover.
          resolve();
        });
      }),
    );
  }
  await Promise.all(stats);
}
