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

import {describeResourceLimit, getResourceLimit} from '../resourceLimits';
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

describe('getResourceLimit', () => {
  test.each([
    ['ENOSPC', 'watch', ['watches']],
    ['EMFILE', 'scandir', ['open-files']],
    ['ENFILE', 'scandir', ['system-open-files']],
  ])('identifies %s from %s in this process', (code, syscall, resources) => {
    expect(getResourceLimit(errnoError(code, syscall))).toEqual({
      process: 'metro',
      resources,
    });
  });

  test.each([
    ['linux', true, 'watch-instances'],
    ['linux', false, 'open-files'],
    ['darwin', true, 'event-streams'],
    ['win32', true, 'open-files'],
  ])(
    'on %s, when a file can be opened: %s, EMFILE from a watch means %s',
    (platform, canOpen, resource) => {
      mockPlatform.mockReturnValue(platform);
      if (!canOpen) {
        mockOpenSync.mockImplementation(() => {
          throw errnoError('EMFILE', 'open');
        });
      }
      expect(getResourceLimit(errnoError('EMFILE', 'watch'))).toEqual({
        process: 'metro',
        resources: [resource],
      });
    },
  );

  test.each([
    [
      poisoned(
        'opendir(/r/n21) -> The user limit on the total number of inotify ' +
          'watches was reached; increase the fs.inotify.max_user_watches sysctl',
      ),
      ['watches'],
    ],
    [
      new Error(
        'watchman::RootResolveError: failed to resolve root: unable to ' +
          'resolve root /r: eden: ext4 is not a FUSE file system. inotify: ' +
          'inotify_init: The user limit on the total number of inotify ' +
          'instances has been reached; increase the ' +
          'fs.inotify.max_user_instances sysctl.',
      ),
      ['watch-instances', 'open-files'],
    ],
    [poisoned('opendir(/r/14/4/3) -> Too many open files'), ['open-files']],
    [
      poisoned('opendir(/r) -> Too many open files in system'),
      ['system-open-files'],
    ],
    [
      new Error(
        'std::runtime_error: Watch is shutting down because ... Failed to ' +
          'start watcher: FSEventStreamCreate failed',
      ),
      ['event-streams', 'open-files'],
    ],
  ])('identifies limits from Watchman: %s', (error, resources) => {
    expect(getResourceLimit(error)).toEqual({process: 'watchman', resources});
  });

  test.each([
    [null],
    [new Error('Socket not found')],
    [errnoError('EACCES', 'scandir')],
    // A full disk
    [errnoError('ENOSPC', 'write')],
    [errnoError('ECONNREFUSED', 'connect')],
  ])('returns null for other errors: %s', error => {
    expect(getResourceLimit(error)).toBe(null);
  });
});

describe('describeResourceLimit', () => {
  test('suggests raising the hard limit on open files, except on Windows', () => {
    const limit = {process: 'metro', resources: ['open-files']} as const;
    expect(describeResourceLimit(limit)).toContain('hard limit');
    mockPlatform.mockReturnValue('win32');
    expect(describeResourceLimit(limit)).not.toContain('hard limit');
  });

  test.each([['watches'], ['system-open-files']] as const)(
    'suggests restarting Watchman after raising the limit on %s',
    resource => {
      expect(
        describeResourceLimit({process: 'watchman', resources: [resource]}),
      ).toContain('watchman shutdown-server');
      expect(
        describeResourceLimit({process: 'metro', resources: [resource]}),
      ).not.toContain('watchman');
    },
  );
});
