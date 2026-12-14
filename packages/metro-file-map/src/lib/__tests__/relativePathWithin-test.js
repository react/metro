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

import typeof PathModule from 'node:path';

let mockPathModule: PathModule;
jest.mock('node:path', () => mockPathModule);

test.each([
  ['posix', '/root/app/.env', '/root', 'app/.env'],
  ['posix', '/root/..env', '/root', '..env'],
  ['posix', '/root/.env', '/root/', '.env'],
  ['posix', '/root/.env', '/root/app/..', '.env'],
  ['posix', '/.env', '/', '.env'],
  ['posix', '/root', '/root', null],
  ['posix', '/', '/', null],
  ['posix', '/root2/.env', '/root', null],
  ['posix', '/root/.env', '/root/app', null],
  ['posix', '/Root/.env', '/root', null],
  ['win32', 'C:\\root\\app\\.env', 'C:\\root', 'app\\.env'],
  ['win32', 'C:\\.env', 'C:\\', '.env'],
  ['win32', 'C:\\root2\\.env', 'C:\\root', null],
  ['win32', 'D:\\root\\app\\.env', 'C:\\root', null],
  ['win32', 'c:\\root\\app\\.env', 'C:\\root', null],
])('on %s, %s relative to %s is %s', (platform, filePath, root, expected) => {
  jest.resetModules();
  mockPathModule = jest.requireActual<PathModule>('node:path')[platform];
  const relativePathWithin = require('../relativePathWithin').default;
  expect(relativePathWithin(root, filePath)).toBe(expected);
});
