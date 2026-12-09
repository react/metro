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

import {getExplodedSourceMapFromIndexMap} from '../getExplodedSourceMap';

const functionMap = {names: ['<global>'], mappings: 'AAA'};
const moduleMap = {
  version: 3,
  sources: ['/root/foo.js'],
  names: ['foo'],
  mappings: 'AAAA',
  x_facebook_sources: [[functionMap]],
};

test('reads one module per section of an index map', () => {
  const indexMap = {
    version: 3,
    sections: [
      {offset: {line: 0, column: 0}, map: {...moduleMap, sources: []}},
      {offset: {line: 5, column: 0}, map: moduleMap},
    ],
  };
  expect(getExplodedSourceMapFromIndexMap(JSON.stringify(indexMap))).toEqual([
    {
      firstLine1Based: 1,
      functionMap,
      map: {mappings: 'AAAA', names: ['foo']},
      path: '',
    },
    {
      firstLine1Based: 6,
      functionMap,
      map: {mappings: 'AAAA', names: ['foo']},
      path: '/root/foo.js',
    },
  ]);
});

test.each([
  ['a basic map', moduleMap],
  [
    'a section with an offset column',
    {version: 3, sections: [{offset: {line: 0, column: 1}, map: moduleMap}]},
  ],
  [
    'a section with several sources',
    {
      version: 3,
      sections: [
        {
          offset: {line: 0, column: 0},
          map: {...moduleMap, sources: ['/root/a.js', '/root/b.js']},
        },
      ],
    },
  ],
  [
    'a nested index map',
    {
      version: 3,
      sections: [
        {
          offset: {line: 0, column: 0},
          map: {
            version: 3,
            sections: [{offset: {line: 0, column: 0}, map: moduleMap}],
          },
        },
      ],
    },
  ],
])('returns null for %s', (_name, map) => {
  expect(getExplodedSourceMapFromIndexMap(JSON.stringify(map))).toBeNull();
});
