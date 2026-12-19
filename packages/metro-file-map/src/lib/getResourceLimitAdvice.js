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

const WATCHES =
  "The limit on inotify watches has been reached. It's shared by all of your " +
  'programs, including Watchman, and every watched directory uses one.\n' +
  'Raise fs.inotify.max_user_watches, or watch fewer directories.';
const WATCH_INSTANCES =
  'The limit on inotify instances has been reached. This is not a limit on ' +
  `the number of files watched, or on open files.\n${RAISE_INSTANCES}`;
// Node raises its soft limit to the hard limit as it starts, so `ulimit -n` in
// a shell can only lower it.
const OPEN_FILES =
  'This process has too many files open at once. This is not a limit on the ' +
  'number of files watched.';
const RAISE_OPEN_FILES =
  'Raise the hard limit on open files, e.g. with `LimitNOFILE` for a systemd ' +
  "service, `nofile` in /etc/security/limits.conf or a container's " +
  '`--ulimit nofile`, or with kern.maxfilesperproc on macOS.';
const SYSTEM_OPEN_FILES =
  'The system has run out of open files, across all programs.\n' +
  'Close some programs, or raise the limit (fs.file-max on Linux, ' +
  'kern.maxfiles on macOS).';
const EVENT_STREAMS =
  "macOS couldn't start a file events (FSEvents) stream, most likely because " +
  'too many are open. Close or restart other programs that watch files.';

// Watchman reports errors only as text. In order, as more than one can match.
const WATCHMAN_LIMITS: ReadonlyArray<[RegExp, string]> = [
  [/fs\.inotify\.max_user_watches/, `${WATCHES}\n${RESTART_WATCHMAN}`],
  // Watchman gives this reason for any EMFILE from inotify_init, which is also
  // what it gets when it has no open files left.
  [
    /fs\.inotify\.max_user_instances/,
    'Watchman has reached a limit on either inotify instances or its own ' +
      `open files, and can't tell which.\n${RAISE_INSTANCES}\n` +
      `If that doesn't help: ${RESET_WATCHMAN}`,
  ],
  [
    /Too many open files in system|total number of file descriptors/,
    `${SYSTEM_OPEN_FILES}\n${RESTART_WATCHMAN}`,
  ],
  [
    /Too many open files/,
    'Watchman has run out of open files. This is not a limit on the number ' +
      `of files watched.\n${RESET_WATCHMAN}`,
  ],
  // Watchman may also have no open files left to start a stream with.
  [
    /FSEventStream(?:Create|Start) failed/,
    `Watchman couldn't start watching. ${EVENT_STREAMS}\n` +
      `If that doesn't help: ${RESET_WATCHMAN}`,
  ],
];

/**
 * If an error from the file system or from Watchman was caused by a limit on
 * open files or watches, what ran out and what to do about it, as indented
 * lines to follow the first line of a message. Otherwise null. It may check
 * whether a limit still applies, so is most accurate soon after the error.
 */
export default function getResourceLimitAdvice(error: unknown): ?string {
  const advice = findAdvice(error);
  return advice != null ? `\n${advice}`.replaceAll('\n', '\n  ') : null;
}

function findAdvice(error: unknown): ?string {
  if (error == null || typeof error !== 'object') {
    return null;
  }
  const {code, message, syscall} = error;
  switch (code) {
    case 'ENOSPC':
      // From anything but a watch, this is a full disk.
      return syscall === 'watch' ? WATCHES : null;
    case 'EMFILE':
      // If this process can open more files, it's a watch that ran out of
      // something else.
      if (syscall === 'watch' && canOpenFile()) {
        switch (os.platform()) {
          case 'darwin':
            return EVENT_STREAMS;
          case 'linux':
            return WATCH_INSTANCES;
        }
      }
      return os.platform() === 'win32'
        ? OPEN_FILES
        : `${OPEN_FILES}\n${RAISE_OPEN_FILES}`;
    case 'ENFILE':
      return SYSTEM_OPEN_FILES;
  }
  if (typeof message !== 'string') {
    return null;
  }
  return WATCHMAN_LIMITS.find(([pattern]) => pattern.test(message))?.[1];
}

function canOpenFile(): boolean {
  try {
    fs.closeSync(fs.openSync(os.devNull, 'r'));
    return true;
  } catch {
    return false;
  }
}
