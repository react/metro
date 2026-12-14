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

import type {BasicSourceMap, MixedSourceMap} from 'metro-source-map';

type RelativizeSourceMapInline = (
  sourceMap: MixedSourceMap,
  sourcesRoot: string,
) => void;

function basicMap(sources: Array<string>): BasicSourceMap {
  return {version: 3, sources, names: [], mappings: ''};
}

function relativizeSources(
  relativizeSourceMapInline: RelativizeSourceMapInline,
  sources: Array<string>,
  sourcesRoot: string,
): Array<string> {
  const map = basicMap([...sources]);
  relativizeSourceMapInline(map, sourcesRoot);
  return map.sources;
}

describe.each([['posix'], ['win32']])('on %s', platform => {
  let relativizeSourceMapInline: RelativizeSourceMapInline;

  beforeEach(() => {
    jest.resetModules();
    const mockPath = jest.requireActual<{
      posix: unknown,
      win32: unknown,
    }>('node:path');
    jest.doMock('node:path', () =>
      platform === 'win32' ? mockPath.win32 : mockPath.posix,
    );
    relativizeSourceMapInline = require('../relativizeSourceMap').default;
  });

  afterEach(() => {
    jest.dontMock('node:path');
  });

  const root = platform === 'win32' ? 'C:\\project' : '/project';
  const abs = (...segments: Array<string>) =>
    platform === 'win32'
      ? 'C:\\project\\' + segments.join('\\')
      : '/project/' + segments.join('/');

  test('relativizes absolute sources with POSIX separators', () => {
    expect(
      relativizeSources(
        relativizeSourceMapInline,
        [abs('src', 'index.js'), abs('node_modules', 'pkg', 'lib', 'a.js')],
        root,
      ),
    ).toEqual(['src/index.js', 'node_modules/pkg/lib/a.js']);
  });

  test('relativizes sources outside the root with POSIX separators', () => {
    const outside =
      platform === 'win32' ? 'C:\\shared\\lib\\b.js' : '/shared/lib/b.js';
    expect(
      relativizeSources(relativizeSourceMapInline, [outside], root),
    ).toEqual(['../shared/lib/b.js']);
  });

  test.each([
    ['__prelude__'],
    ['src/already-relative.js'],
    ['custom://x'],
    ['webpack://app/src/index.js'],
    ['http://localhost:8081/src/index.js'],
    [
      platform === 'win32'
        ? 'virtual:C:\\project\\src\\generated.js'
        : 'virtual:/project/src/generated.js',
    ],
  ])('leaves non-absolute source %s unchanged', source => {
    expect(
      relativizeSources(relativizeSourceMapInline, [source], root),
    ).toEqual([source]);
  });

  test('does not throw on null sources', () => {
    // $FlowFixMe[incompatible-type] Source maps parsed from JSON may contain null sources.
    const sources: Array<string> = [null, abs('a.js')];
    expect(relativizeSources(relativizeSourceMapInline, sources, root)).toEqual(
      [null, 'a.js'],
    );
  });

  test('relativizes the sources of every section of an index map', () => {
    const map: MixedSourceMap = {
      version: 3,
      sections: [
        {offset: {line: 0, column: 0}, map: basicMap([abs('a.js')])},
        {
          offset: {line: 1, column: 0},
          map: basicMap(['__prelude__', abs('dir', 'b.js')]),
        },
      ],
    };
    relativizeSourceMapInline(map, root);
    expect(map).toEqual({
      version: 3,
      sections: [
        {offset: {line: 0, column: 0}, map: basicMap(['a.js'])},
        {
          offset: {line: 1, column: 0},
          map: basicMap(['__prelude__', 'dir/b.js']),
        },
      ],
    });
  });
});

describe('on win32', () => {
  test('leaves sources on another drive unchanged', () => {
    jest.resetModules();
    const mockPath = jest.requireActual<{win32: unknown}>('node:path');
    jest.doMock('node:path', () => mockPath.win32);
    const relativizeSourceMapInline: RelativizeSourceMapInline =
      require('../relativizeSourceMap').default;
    expect(
      relativizeSources(
        relativizeSourceMapInline,
        ['D:\\other\\c.js', 'C:\\project\\d.js'],
        'C:\\project',
      ),
    ).toEqual(['D:\\other\\c.js', 'd.js']);
    jest.dontMock('node:path');
  });
});
