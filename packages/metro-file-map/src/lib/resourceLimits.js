/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

import * as fs from 'node:fs';
import * as os from 'node:os';

/**
 * - `open-files`: files, pipes and sockets one process has open at once.
 * - `system-open-files`: the same, across every process.
 * - `watches`: inotify watches, one for each directory watched by any of a
 *   user's processes.
 * - `watch-instances`: inotify instances, of which each process that watches
 *   files uses at least one.
 * - `event-streams`: macOS FSEvents streams.
 */
export type LimitedResource =
  | 'event-streams'
  | 'open-files'
  | 'system-open-files'
  | 'watch-instances'
  | 'watches';

export type ResourceLimit = Readonly<{
  // Whose limit was reached: this process's, or the Watchman server's. They
  // have separate limits on open files.
  process: 'metro' | 'watchman',
  // What ran out. More than one where the error doesn't distinguish them, most
  // likely first.
  resources: ReadonlyArray<LimitedResource>,
}>;

// Watchman reports errors only as text. In order, as more than one can match.
const WATCHMAN_LIMITS: ReadonlyArray<[RegExp, ReadonlyArray<LimitedResource>]> =
  [
    [/fs\.inotify\.max_user_watches/, ['watches']],
    // Watchman gives this reason for any EMFILE from inotify_init, which is also
    // what it gets when it has no open files left.
    [/fs\.inotify\.max_user_instances/, ['watch-instances', 'open-files']],
    [
      /Too many open files in system|total number of file descriptors/,
      ['system-open-files'],
    ],
    [/Too many open files/, ['open-files']],
    // Watchman may also have no open files left to start a stream with.
    [/FSEventStream(?:Create|Start) failed/, ['event-streams', 'open-files']],
  ];

/**
 * The resource limit that caused an error from the file system, or from
 * Watchman, or null if it has another cause. It may check whether a limit
 * still applies, so is most accurate soon after the error.
 */
export function getResourceLimit(error: unknown): ?ResourceLimit {
  if (error == null || typeof error !== 'object') {
    return null;
  }
  const {code, message, syscall} = error;
  switch (code) {
    case 'ENOSPC':
      // From anything but a watch, this is a full disk.
      return syscall == null || syscall === 'watch'
        ? {process: 'metro', resources: ['watches']}
        : null;
    case 'EMFILE':
      if (syscall === 'watch') {
        switch (os.platform()) {
          case 'darwin':
            // libuv reports any failure to start an FSEvents stream as EMFILE.
            return {process: 'metro', resources: ['event-streams']};
          case 'linux':
            // inotify_init also fails with EMFILE when there are too many
            // inotify instances, even if this process can open more files.
            if (canOpenFile()) {
              return {process: 'metro', resources: ['watch-instances']};
            }
        }
      }
      return {process: 'metro', resources: ['open-files']};
    case 'ENFILE':
      return {process: 'metro', resources: ['system-open-files']};
  }
  if (typeof message === 'string') {
    for (const [pattern, resources] of WATCHMAN_LIMITS) {
      if (pattern.test(message)) {
        return {process: 'watchman', resources};
      }
    }
  }
  return null;
}

function canOpenFile(): boolean {
  try {
    fs.closeSync(fs.openSync(os.devNull, 'r'));
    return true;
  } catch {
    return false;
  }
}

const RAISE_WATCHES =
  'Raise fs.inotify.max_user_watches, or watch fewer directories.';
const RAISE_INSTANCES =
  'Raise fs.inotify.max_user_instances, or close other programs that watch ' +
  'files.';
const RESET_WATCHMAN =
  'Watchman uses several open files for every directory tree it watches, and ' +
  'goes on watching each one, even after it restarts, until told to stop. To ' +
  'stop every watch, including those of other projects and tools, run ' +
  '`watchman watch-del-all`, then `watchman shutdown-server`. Otherwise, ' +
  'raise the limit on open files that Watchman is started with.';
const RESTART_WATCHMAN =
  'Watchman stops watching once it reaches this limit, until it restarts, so ' +
  'then run `watchman shutdown-server`.';
// Node raises its soft limit to the hard limit as it starts, so `ulimit -n` in
// a shell can only lower it.
const RAISE_OPEN_FILES =
  'Raise the hard limit on open files, e.g. with `LimitNOFILE` for a systemd ' +
  "service, `nofile` in /etc/security/limits.conf or a container's " +
  '`--ulimit nofile`, or with kern.maxfilesperproc on macOS.';
const CLOSE_STREAMS =
  "macOS couldn't start a file events (FSEvents) stream, most likely because " +
  'too many are open. Close or restart other programs that watch files.';

/**
 * What ran out, and what to do about it, one sentence or more to a line.
 */
export function describeResourceLimit({
  process: limitedProcess,
  resources,
}: ResourceLimit): string {
  const isWatchman = limitedProcess === 'watchman';
  if (isWatchman && resources.length > 1) {
    return resources[0] === 'watch-instances'
      ? 'Watchman has reached a limit on either inotify instances or its own ' +
          `open files, and can't tell which.\n${RAISE_INSTANCES}\n` +
          `If that doesn't help: ${RESET_WATCHMAN}`
      : `Watchman couldn't start watching. ${CLOSE_STREAMS}\n` +
          `If that doesn't help: ${RESET_WATCHMAN}`;
  }
  switch (resources[0]) {
    case 'watches':
      return (
        "The limit on inotify watches has been reached. It's shared by all " +
        'of your programs, including Watchman, and every watched directory ' +
        `uses one.\n${RAISE_WATCHES}` +
        (isWatchman ? `\n${RESTART_WATCHMAN}` : '')
      );
    case 'watch-instances':
      return (
        'The limit on inotify instances has been reached. This is not a ' +
        'limit on the number of files watched, or on open files.' +
        `\n${RAISE_INSTANCES}`
      );
    case 'system-open-files':
      return (
        'The system has run out of open files, across all programs.\n' +
        'Close some programs, or raise the limit (fs.file-max on Linux, ' +
        'kern.maxfiles on macOS).' +
        (isWatchman ? `\n${RESTART_WATCHMAN}` : '')
      );
    case 'event-streams':
      return CLOSE_STREAMS;
    default:
      return isWatchman
        ? 'Watchman has run out of open files. This is not a limit on the ' +
            `number of files watched.\n${RESET_WATCHMAN}`
        : 'This process has too many files open at once. This is not a limit ' +
            'on the number of files watched.' +
            (os.platform() === 'win32' ? '' : `\n${RAISE_OPEN_FILES}`);
  }
}

/**
 * Indent a description of a limit, if any, to follow the first line of a
 * message.
 */
export function formatResourceLimit(limit: ?ResourceLimit): string {
  if (limit == null) {
    return '';
  }
  return describeResourceLimit(limit)
    .split('\n')
    .map(line => `\n  ${line}`)
    .join('');
}

/**
 * A directory could not be read because of a resource limit, so what it
 * contains is unknown.
 */
export class ResourceLimitError extends Error {
  // The error from the file system.
  readonly error: Error;

  constructor(message: string, error: Error, limit: ResourceLimit) {
    super(`${message}: ${error.message}${formatResourceLimit(limit)}`);
    this.name = 'ResourceLimitError';
    this.error = error;
  }
}
