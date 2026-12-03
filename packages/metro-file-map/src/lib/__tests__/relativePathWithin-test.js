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
  ['posix', '/root', '/root/app/.env', 'app/.env'],
  ['posix', '/root', '/root/..env', '..env'],
  ['posix', '/root', '/root', null],
  ['posix', '/root', '/root2/.env', null],
  ['posix', '/root/app', '/root/.env', null],
  ['win32', 'C:\\root', 'C:\\root\\app\\.env', 'app\\.env'],
  ['win32', 'C:\\root', 'C:\\root2\\.env', null],
  ['win32', 'C:\\root', 'D:\\root\\app\\.env', null],
])('on %s, %s contains %s at %s', (platform, root, filePath, expected) => {
  jest.resetModules();
  mockPathModule = jest.requireActual<PathModule>('node:path')[platform];
  const relativePathWithin = require('../relativePathWithin').default;
  expect(relativePathWithin(root, filePath)).toBe(expected);
});
