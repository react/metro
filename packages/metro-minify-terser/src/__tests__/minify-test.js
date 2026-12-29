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

'use strict';

import type {MinifierOptions} from 'metro-transform-worker';

const minify = require('..');

type BasicSourceMap = NonNullable<MinifierOptions['map']>;

jest.mock('terser', () => ({
  minify: jest.fn(code => {
    return Promise.resolve({
      code: code.replace(/(^|\W)\s+/g, '$1'),
      map: {},
    });
  }),
}));
const {objectContaining} = expect;

function getFakeMap(): BasicSourceMap {
  return {
    version: 3,
    sources: ['?'],
    mappings: '',
    names: [],
  };
}

const baseOptions: MinifierOptions = {
  code: '',
  map: getFakeMap(),
  filename: '',
  reserved: [],
  config: {},
};

describe('Minification:', () => {
  const filename = '/arbitrary/file.js';
  const code = 'arbitrary(code)';
  let map: BasicSourceMap;
  let terser;

  beforeEach(() => {
    terser = require('terser');
    /* $FlowFixMe[incompatible-type](>=0.99.0 site=react_native_fb) This comment suppresses an
     * error found when Flow v0.99 was deployed. To see the error, delete this
     * comment and run Flow. */
    terser.minify.mockClear();
    /* $FlowFixMe[incompatible-type](>=0.99.0 site=react_native_fb) This comment suppresses an
     * error found when Flow v0.99 was deployed. To see the error, delete this
     * comment and run Flow. */
    terser.minify.mockResolvedValue({code: '', map: '{}'});
    map = getFakeMap();
  });

  test('passes file name, code, and source map to `terser`', async () => {
    await minify({
      ...baseOptions,
      code,
      map,
      filename,
      config: {sourceMap: {includeSources: false}},
    });
    expect(terser.minify).toBeCalledWith(
      code,
      objectContaining({
        sourceMap: {
          content: map,
          includeSources: false,
        },
      }),
    );
  });

  test('keeps the names reserved in `mangle` along with the passed `reserved`', async () => {
    await minify({
      ...baseOptions,
      reserved: ['_$$_METRO_DEPENDENCY_MAP'],
      config: {mangle: {toplevel: true, reserved: ['BigInteger', 'ECPair']}},
    });
    expect(terser.minify).toBeCalledWith(
      '',
      objectContaining({
        mangle: {
          toplevel: true,
          reserved: ['BigInteger', 'ECPair', '_$$_METRO_DEPENDENCY_MAP'],
        },
      }),
    );
  });

  test('returns the code provided by terser', async () => {
    /* $FlowFixMe[incompatible-type](>=0.99.0 site=react_native_fb) This comment suppresses an
     * error found when Flow v0.99 was deployed. To see the error, delete this
     * comment and run Flow. */
    terser.minify.mockResolvedValue({code, map: '{}'});
    const result = await minify(baseOptions);
    expect(result.code).toBe(code);
  });

  test('parses the source map object provided by terser and sets the sources property', async () => {
    /* $FlowFixMe[incompatible-type](>=0.99.0 site=react_native_fb) This comment suppresses an
     * error found when Flow v0.99 was deployed. To see the error, delete this
     * comment and run Flow. */
    terser.minify.mockResolvedValue({map: JSON.stringify(map), code: ''});
    const result = await minify({...baseOptions, filename});
    expect(result.map).toEqual({...map, sources: [filename]});
  });

  test('returns the decoded source map provided by terser, and encodes `map` only when read', async () => {
    const decodedMap = {...map, mappings: [[[0, 0, 0, 0]]]};
    let encodeCount = 0;
    /* $FlowFixMe[incompatible-type] The mocked `minify` result isn't typed as
     * Terser's. */
    terser.minify.mockResolvedValue({
      code: '',
      decoded_map: decodedMap,
      // $FlowFixMe[unsafe-getters-setters]
      get map() {
        encodeCount++;
        return JSON.stringify(map);
      },
    });
    const result = await minify({...baseOptions, filename});
    expect(result.decodedMap).toEqual(decodedMap);
    expect(encodeCount).toBe(0);
    expect(result.map).toEqual({...map, sources: [filename]});
    expect(result.map).toBe(result.map);
    expect(encodeCount).toBe(1);
  });
});
