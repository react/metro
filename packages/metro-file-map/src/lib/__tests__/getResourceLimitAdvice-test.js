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

import getResourceLimitAdvice from '../getResourceLimitAdvice';
import * as fs from 'node:fs';
import * as os from 'node:os';

jest.mock('node:os', () => ({
  ...jest.requireActual<{...}>('node:os'),
  platform: jest.fn(),
}));
jest.mock('node:fs', () => ({
  ...jest.requireActual<{...}>('node:fs'),
  openSync: jest.fn(),
  closeSync: jest.fn(),
}));

const mockPlatform: JestMockFn<[], string> = os.platform as $FlowFixMe;
const mockOpenSync: JestMockFn<[], number> = fs.openSync as $FlowFixMe;

const errnoError = (code: string, syscall: string): Error => {
  const error = new Error(`${code}: ${syscall}`);
  // $FlowFixMe[prop-missing] - Node's system errors carry a code and syscall.
  error.code = code;
  // $FlowFixMe[prop-missing] - as above
  error.syscall = syscall;
  return error;
};

const poisoned = (reason: string) =>
  new Error(
    'A non-recoverable condition has triggered.  Watchman needs your help!\n' +
      `The triggering condition was at timestamp=1797114689: ${reason}\n` +
      'All requests will continue to fail with this message until you ' +
      'resolve\nthe underlying problem.',
  );

beforeEach(() => {
  mockPlatform.mockReturnValue('linux');
  mockOpenSync.mockReturnValue(1);
});

test.each([
  ['ENOSPC', 'watch', /limit on inotify watches/],
  ['EMFILE', 'scandir', /This process has too many files open/],
  ['ENFILE', 'scandir', /The system has run out of open files/],
])('%s from %s is a limit on this process', (code, syscall, expected) => {
  const advice = getResourceLimitAdvice(errnoError(code, syscall));
  expect(advice).toMatch(expected);
  expect(advice).not.toContain('watchman shutdown-server');
});

test.each([
  ['linux', true, /limit on inotify instances/],
  ['linux', false, /This process has too many files open[^]*hard limit/],
  ['darwin', true, /couldn't start a file events \(FSEvents\) stream/],
  ['darwin', false, /This process has too many files open[^]*hard limit/],
  // There is no limit to raise.
  ['win32', true, /This process has too many files open.*$/],
])(
  'on %s, when a file can be opened: %s, EMFILE from a watch means %s',
  (platform, canOpen, expected) => {
    mockPlatform.mockReturnValue(platform);
    if (!canOpen) {
      mockOpenSync.mockImplementation(() => {
        throw errnoError('EMFILE', 'open');
      });
    }
    expect(getResourceLimitAdvice(errnoError('EMFILE', 'watch'))).toMatch(
      expected,
    );
  },
);

test.each([
  [
    poisoned(
      'opendir(/r/n21) -> The user limit on the total number of inotify ' +
        'watches was reached; increase the fs.inotify.max_user_watches sysctl',
    ),
    /limit on inotify watches/,
  ],
  [
    new Error(
      'watchman::RootResolveError: failed to resolve root: unable to ' +
        'resolve root /r: eden: ext4 is not a FUSE file system. inotify: ' +
        'inotify_init: The user limit on the total number of inotify ' +
        'instances has been reached; increase the ' +
        'fs.inotify.max_user_instances sysctl.',
    ),
    /either inotify instances or its own open files/,
  ],
  [
    poisoned('opendir(/r/14/4/3) -> Too many open files'),
    /Watchman has run out of open files/,
  ],
  [
    poisoned('opendir(/r) -> Too many open files in system'),
    /The system has run out of open files/,
  ],
  [
    new Error(
      'std::runtime_error: Watch is shutting down because ... Failed to ' +
        'start watcher: FSEventStreamCreate failed',
    ),
    /Watchman couldn't start watching.*FSEvents/,
  ],
])('finds the limit that Watchman reached: %s', (error, expected) => {
  const advice = getResourceLimitAdvice(error);
  expect(advice).toMatch(expected);
  expect(advice).toContain('watchman shutdown-server');
});

test.each([
  [null],
  [new Error('Socket not found')],
  [errnoError('EACCES', 'scandir')],
  // A full disk
  [errnoError('ENOSPC', 'write')],
  [errnoError('ECONNREFUSED', 'connect')],
])('returns null for other errors: %s', error => {
  expect(getResourceLimitAdvice(error)).toBe(null);
});

test('is indented, to follow the first line of a message', () => {
  expect(getResourceLimitAdvice(errnoError('ENOSPC', 'watch'))).toMatch(
    /^(\n {2}\S.*)+$/,
  );
});
