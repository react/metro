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

import type {WatcherIncludedFiles} from '../../flow-types';

import {getWatchRoot, isIncluded} from '../common';
import fs from 'node:fs';
import os from 'node:os';
import {join} from 'node:path';

describe('isIncluded', () => {
  const included: WatcherIncludedFiles = {
    extensions: new Set(['js', 'json', 'env', 'local', 'd.ts']),
    basenames: new Set(['package.json', 'BUCK']),
    basenamePrefixes: ['.metro-health-check'],
  };

  test.each([
    [join('src', 'index.js'), true],
    [join('src', 'index.test.js'), true],
    [join('src', 'data.json'), true],
    ['BUCK', true],
    [join('node_modules', 'foo', 'BUCK'), true],
    [join('src', '.metro-health-check-abc123'), true],
    [join('src', 'index.ts'), false],
    [join('src', 'js'), false],
    [join('src', 'BUCK.v2'), false],
    [join('src', 'x-.metro-health-check'), false],
    [join('.hidden', 'index.js'), true],
    ['.env', true],
    ['.env.local', true],
    [join('src', '.js'), true],
    [join('src', 'types.d.ts'), true],
    ['.envrc', false],
    [join('src', 'index.js.map'), false],
  ])('regular file %s -> %s', (relativePath, expected) => {
    expect(isIncluded('f', included, relativePath)).toBe(expected);
  });

  test.each([['d'], ['l'], [null]])(
    'type %s is not checked against included files',
    type => {
      expect(isIncluded(type, included, 'foo.ts')).toBe(true);
    },
  );

  test.each([
    ['.env.development', true],
    [join('app', '.env.development'), true],
    [join('other', '.env.development'), false],
    [join('app', 'nested', '.env.development'), false],
    [join('app', '.env.production'), false],
  ])('regular file %s with listed paths -> %s', (relativePath, expected) => {
    expect(
      isIncluded(
        'f',
        {
          ...included,
          paths: new Set(['.env.development', join('app', '.env.development')]),
        },
        relativePath,
      ),
    ).toBe(expected);
  });

  test('null included files include every regular file', () => {
    expect(isIncluded('f', null, join('src', 'foo.ts'))).toBe(true);
  });
});

describe('getWatchRoot', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('skips expansion for Windows paths without ~', () => {
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realpath = jest.spyOn(fs.realpathSync, 'native');
    const root = 'C:\\workspace\\linked-project';
    expect(getWatchRoot(root)).toBe(root);
    expect(realpath).not.toHaveBeenCalled();
  });
});
