/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

import {formatTable, parseTargets} from '../benchmarks/hermes_bytecode_size';

test('parses <entry>:<platform> into a prod bundle and requires --hermesc', () => {
  expect(
    parseTargets(['src/App.js:ios'], {hermesc: '/bin/hermesc'}).map(b => [
      b.name,
      b.hermesc,
    ]),
  ).toEqual([['App-ios', '/bin/hermesc']]);
  expect(() => parseTargets(['src/App.js:ios'], {})).toThrow(
    'Missing --hermesc for hermes_bytecode_size',
  );
  expect(() => parseTargets(['Entry.js'], {hermesc: '/bin/hermesc'})).toThrow(
    'Missing platform in "Entry.js"',
  );
});

test('formats sizes, deltas, and byte identity of every run', () => {
  const samples = (bundleSize, bytecodeSize, hashes) =>
    hashes.map(bytecodeHash => ({bundleSize, bytecodeHash, bytecodeSize}));
  const results = new Map([
    [
      'App-ios',
      new Map([
        ['unpatched', samples(2000, 1000, ['a', 'a'])],
        ['smaller', samples(1900, 990, ['b', 'b'])],
        ['same', samples(2000, 1000, ['a', 'a'])],
      ]),
    ],
  ]);
  const table = formatTable(
    [{name: 'App-ios'}],
    [{name: 'unpatched'}, {name: 'smaller'}, {name: 'same'}],
    results,
  );
  expect(table.split('\n').slice(2, 5)).toEqual([
    '| App-ios | unpatched | 2,000 |  | 1,000 |  | yes |',
    '| App-ios | smaller | 1,900 | -5.00% | 990 | -1.00% | NO |',
    '| App-ios | same | 2,000 | +0.00% | 1,000 | +0.00% | yes |',
  ]);
});
