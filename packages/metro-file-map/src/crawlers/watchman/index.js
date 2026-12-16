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

import type {WatchmanClockSpec} from '../../flow-types';
import type {
  CanonicalPath,
  CrawlerOptions,
  CrawlResult,
  FileData,
  FileMetadata,
  Path,
} from '../../flow-types';
import type {WatchmanQueryResponse, WatchmanWatchResponse} from 'fb-watchman';

import canWatchmanSync from '../../lib/canWatchmanSync';
import getResourceLimitAdvice from '../../lib/getResourceLimitAdvice';
import hasIncludedExtension from '../../lib/hasIncludedExtension';
import normalizePathSeparatorsToPosix from '../../lib/normalizePathSeparatorsToPosix';
import normalizePathSeparatorsToSystem from '../../lib/normalizePathSeparatorsToSystem';
import relativePathWithin from '../../lib/relativePathWithin';
import {RootPathUtils} from '../../lib/RootPathUtils';
import {planQuery} from './planQuery';
import watchman from 'fb-watchman';
import invariant from 'invariant';
import * as path from 'node:path';
import {performance} from 'node:perf_hooks';

type WatchmanRoots = Map<
  string, // Posix-separated absolute path
  Readonly<{directoryFilters: Array<string>, watcher: string}>,
>;

const WATCHMAN_WARNING_INITIAL_DELAY_MILLISECONDS = 10000;
const WATCHMAN_WARNING_INTERVAL_MILLISECONDS = 20000;

const watchmanURL = 'https://facebook.github.io/watchman/docs/troubleshooting';

function makeWatchmanError(error: Error): Error {
  error.message =
    `Watchman error: ${error.message.trim()}.` +
    (getResourceLimitAdvice(error) != null
      ? ''
      : ` Make sure watchman is running for this project. See ${watchmanURL}.`);
  return error;
}

export default async function watchmanCrawl({
  abortSignal,
  additionalBasenames = [],
  additionalFiles = [],
  computeSha1,
  extensions,
  ignore,
  includeSymlinks,
  onStatus,
  perfLogger,
  previousState,
  rootDir,
  roots,
  subpath,
}: CrawlerOptions): Promise<CrawlResult> {
  abortSignal?.throwIfAborted();

  const client = new watchman.Client();
  const pathUtils = new RootPathUtils(rootDir);
  const onAbort = () => client.end();
  abortSignal?.addEventListener('abort', onAbort);

  perfLogger?.point('watchmanCrawl_start');

  const newClocks = new Map<Path, WatchmanClockSpec>();

  // Listed files under a crawled root, by watch root, as posix paths relative
  // to the watch root.
  const additionalFilesByWatchRoot = new Map<string, Set<string>>();

  let clientError;
  client.on('error', error => {
    clientError = makeWatchmanError(error);
    // fb-watchman doesn't answer the commands waiting on a connection that
    // fails. Ending the client does, with an error.
    client.end();
  });

  const cmd = async <T>(
    command: 'watch-project' | 'query',
    // $FlowFixMe[unclear-type] - Fix to use fb-watchman types
    ...args: Array<any>
  ): Promise<T> => {
    let didLogWatchmanWaitMessage = false;
    const startTime = performance.now();
    const logWatchmanWaitMessage = () => {
      didLogWatchmanWaitMessage = true;
      onStatus({
        type: 'watchman_slow_command',
        timeElapsed: performance.now() - startTime,
        command,
      });
    };
    let intervalOrTimeoutId:
      ReturnType<typeof setTimeout> | ReturnType<typeof setInterval> =
      setTimeout(() => {
        logWatchmanWaitMessage();
        intervalOrTimeoutId = setInterval(
          logWatchmanWaitMessage,
          WATCHMAN_WARNING_INTERVAL_MILLISECONDS,
        );
      }, WATCHMAN_WARNING_INITIAL_DELAY_MILLISECONDS);
    try {
      const response = await new Promise<WatchmanQueryResponse>(
        (resolve, reject) =>
          // $FlowFixMe[incompatible-type] - dynamic call of command
          client.command(
            [command, ...args],
            (error: ?Error, result: WatchmanQueryResponse) =>
              error ? reject(makeWatchmanError(error)) : resolve(result),
          ),
      );
      if ('warning' in response) {
        onStatus({
          type: 'watchman_warning',
          warning: response.warning,
          command,
        });
      }
      // $FlowFixMe[incompatible-type]
      return response;
    } finally {
      clearInterval(intervalOrTimeoutId);
      if (didLogWatchmanWaitMessage) {
        onStatus({
          type: 'watchman_slow_command_complete',
          timeElapsed: performance.now() - startTime,
          command,
        });
      }
    }
  };

  async function getWatchmanRoots(
    roots: ReadonlyArray<Path>,
  ): Promise<WatchmanRoots> {
    perfLogger?.point('watchmanCrawl/getWatchmanRoots_start');
    const watchmanRoots: WatchmanRoots = new Map();
    await Promise.all(
      roots.map(async (root, index) => {
        perfLogger?.point(`watchmanCrawl/watchProject_${index}_start`);
        const response = await cmd<WatchmanWatchResponse>(
          'watch-project',
          root,
        );
        perfLogger?.point(`watchmanCrawl/watchProject_${index}_end`);
        for (const filePath of additionalFiles) {
          const relativePath = relativePathWithin(root, filePath);
          if (relativePath != null) {
            let watchRootFiles = additionalFilesByWatchRoot.get(response.watch);
            if (watchRootFiles == null) {
              watchRootFiles = new Set();
              additionalFilesByWatchRoot.set(response.watch, watchRootFiles);
            }
            watchRootFiles.add(
              (response.relative_path ? response.relative_path + '/' : '') +
                normalizePathSeparatorsToPosix(relativePath),
            );
          }
        }
        const existing = watchmanRoots.get(response.watch);
        // A root can only be filtered if it was never seen with a
        // relative_path before.
        const canBeFiltered = !existing || existing.directoryFilters.length > 0;

        if (canBeFiltered) {
          if (response.relative_path) {
            watchmanRoots.set(response.watch, {
              watcher: response.watcher,
              directoryFilters: (existing?.directoryFilters || []).concat(
                response.relative_path,
              ),
            });
          } else {
            // Make the filter directories an empty array to signal that this
            // root was already seen and needs to be watched for all files or
            // directories.
            watchmanRoots.set(response.watch, {
              watcher: response.watcher,
              directoryFilters: [],
            });
          }
        }
      }),
    );
    perfLogger?.point('watchmanCrawl/getWatchmanRoots_end');
    return watchmanRoots;
  }

  async function queryWatchmanForDirs(rootProjectDirMappings: WatchmanRoots) {
    perfLogger?.point('watchmanCrawl/queryWatchmanForDirs_start');
    const results = new Map<string, WatchmanQueryResponse>();
    const incrementalDirectories: Array<string> = [];
    let isFresh = false;

    await Promise.all(
      Array.from(rootProjectDirMappings).map(
        async ([posixSeparatedRoot, {directoryFilters, watcher}], index) => {
          // Jest is only going to store one type of clock; a string that
          // represents a local clock. However, the Watchman crawler supports
          // a second type of clock that can be written by automation outside of
          // Jest, called an "scm query", which fetches changed files based on
          // source control mergebases. The reason this is necessary is because
          // local clocks are not portable across systems, but scm queries are.
          // By using scm queries, we can create the haste map on a different
          // system and import it, transforming the clock into a local clock.
          const since = previousState.clocks.get(
            normalizePathSeparatorsToPosix(
              pathUtils.absoluteToNormal(
                normalizePathSeparatorsToSystem(posixSeparatedRoot),
              ),
            ),
          );

          perfLogger?.annotate({
            bool: {
              [`watchmanCrawl/query_${index}_has_clock`]: since != null,
            },
          });

          const {query, queryGenerator} = planQuery({
            since,
            extensions,
            additionalBasenames,
            additionalFiles: [
              ...(additionalFilesByWatchRoot.get(posixSeparatedRoot) ?? []),
            ],
            directoryFilters,
            includeSha1: computeSha1,
            includeSymlinks,
          });
          if (
            !canWatchmanSync(
              normalizePathSeparatorsToSystem(posixSeparatedRoot),
            )
          ) {
            query.sync_timeout = 0;
          }

          perfLogger?.annotate({
            string: {
              [`watchmanCrawl/query_${index}_watcher`]: watcher ?? 'unknown',
              [`watchmanCrawl/query_${index}_generator`]: queryGenerator,
            },
          });

          perfLogger?.point(`watchmanCrawl/query_${index}_start`);
          const response = await cmd<WatchmanQueryResponse>(
            'query',
            posixSeparatedRoot,
            query,
          );
          perfLogger?.point(`watchmanCrawl/query_${index}_end`);

          // When a source-control query is used, we ignore the "is fresh"
          // response from Watchman because it will be true despite the query
          // being incremental.
          const isSourceControlQuery =
            typeof since !== 'string' && since?.scm?.['mergebase-with'] != null;
          if (!isSourceControlQuery && response.is_fresh_instance) {
            isFresh = true;
          } else {
            const fsRoot = normalizePathSeparatorsToSystem(posixSeparatedRoot);
            incrementalDirectories.push(
              ...(directoryFilters.length > 0
                ? directoryFilters.map(filter => path.join(fsRoot, filter))
                : [fsRoot]),
            );
          }

          results.set(posixSeparatedRoot, response);
        },
      ),
    );

    perfLogger?.point('watchmanCrawl/queryWatchmanForDirs_end');

    return {
      incrementalDirectories,
      isFresh,
      results,
    };
  }

  const removedFiles: Set<CanonicalPath> = new Set();
  let results: Map<string, WatchmanQueryResponse>;
  // Whether Watchman listed every file in any watch root, because it couldn't
  // say what changed since a clock.
  let isFresh = false;
  // The directories it did give only the changes to.
  let incrementalDirectories: ReadonlyArray<string> = [];
  let queryError: ?Error;
  try {
    const watchmanRoots = await getWatchmanRoots(roots);
    const watchmanFileResults = await queryWatchmanForDirs(watchmanRoots);
    results = watchmanFileResults.results;
    isFresh = watchmanFileResults.isFresh;
    incrementalDirectories = watchmanFileResults.incrementalDirectories;
  } catch (e) {
    queryError = e;
  }
  client.end();
  abortSignal?.removeEventListener('abort', onAbort);

  if (results == null) {
    if (clientError) {
      perfLogger?.annotate({
        string: {
          'watchmanCrawl/client_error':
            clientError.message ?? '[message missing]',
        },
      });
    }
    if (queryError) {
      perfLogger?.annotate({
        string: {
          'watchmanCrawl/query_error':
            queryError.message ?? '[message missing]',
        },
      });
    }
    perfLogger?.point('watchmanCrawl_end');
    abortSignal?.throwIfAborted();
    throw (
      clientError ?? queryError ?? new Error('Watchman file results missing')
    );
  }

  perfLogger?.point('watchmanCrawl/processResults_start');

  let changedFiles: FileData = new Map();
  const extensionSet = new Set(extensions);
  const additionalBasenameSet = new Set(additionalBasenames);

  for (const [watchRoot, response] of results) {
    const watchRootFiles = additionalFilesByWatchRoot.get(watchRoot);
    const fsRoot = normalizePathSeparatorsToSystem(watchRoot);
    const relativeFsRoot = pathUtils.absoluteToNormal(fsRoot);
    newClocks.set(
      normalizePathSeparatorsToPosix(relativeFsRoot),
      // Ensure we persist only the local clock.
      typeof response.clock === 'string'
        ? response.clock
        : response.clock.clock,
    );

    for (const fileData of response.files) {
      // The query asks Watchman for regular files by the last segment of each
      // extension (see planQuery), so keep only listed files and those with a
      // listed extension or basename.
      const basename = fileData.name.slice(fileData.name.lastIndexOf('/') + 1);
      if (
        fileData.exists &&
        fileData.type !== 'l' &&
        !hasIncludedExtension(extensionSet, basename) &&
        !additionalBasenameSet.has(basename) &&
        watchRootFiles?.has(fileData.name) !== true
      ) {
        continue;
      }
      const filePath =
        fsRoot + path.sep + normalizePathSeparatorsToSystem(fileData.name);
      const relativeFilePath = pathUtils.absoluteToNormal(filePath);

      if (!fileData.exists) {
        removedFiles.add(relativeFilePath);
      } else if (!ignore(filePath)) {
        const {mtime_ms, size} = fileData;
        invariant(
          mtime_ms != null && size != null,
          'missing file data in watchman response',
        );
        const mtime =
          typeof mtime_ms === 'number' ? mtime_ms : mtime_ms.toNumber();

        let sha1hex = fileData['content.sha1hex'];
        if (typeof sha1hex !== 'string' || sha1hex.length !== 40) {
          sha1hex = undefined;
        }

        let symlinkInfo: 0 | 1 | string = 0;
        if (fileData.type === 'l') {
          symlinkInfo = fileData['symlink_target'] ?? 1;
        }
        if (typeof symlinkInfo === 'string') {
          symlinkInfo = normalizePathSeparatorsToPosix(
            pathUtils.resolveSymlinkToNormal(relativeFilePath, symlinkInfo),
          );
        }

        const nextData: FileMetadata = [
          mtime,
          size,
          0,
          sha1hex ?? null,
          symlinkInfo,
        ];

        changedFiles.set(relativeFilePath, nextData);
      }
    }
  }

  if (isFresh) {
    const difference = previousState.fileSystem.getDifference(changedFiles, {
      subpath,
    });
    changedFiles = difference.changedFiles;
    for (const file of difference.removedFiles) {
      const filePath = pathUtils.normalToAbsolute(file);
      // Where Watchman gave only changes, a file it didn't mention is unchanged.
      if (
        !incrementalDirectories.some(
          directory => relativePathWithin(directory, filePath) != null,
        )
      ) {
        removedFiles.add(file);
      }
    }
  }

  perfLogger?.point('watchmanCrawl/processResults_end');
  perfLogger?.point('watchmanCrawl_end');
  abortSignal?.throwIfAborted();
  return {
    changedFiles,
    removedFiles,
    clocks: newClocks,
  };
}
