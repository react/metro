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

const Metro = require('../../..');
const execBundle = require('../execBundle');

jest.setTimeout(30 * 1000);

test.each([[true], [false]])(
  'calls inlined functions with an undefined `this` (dev=%s)',
  async dev => {
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const config = {
      ...baseConfig,
      transformer: {
        ...baseConfig.transformer,
        getTransformOptions: async () => ({
          transform: {experimentalImportSupport: true, inlineRequires: true},
        }),
      },
    };

    const result = await Metro.runBuild(config, {
      entry: 'inline-requires-this/index.js',
      dev,
      minify: !dev,
    });

    expect(execBundle(result.code)).toEqual({commonJS: true, esm: true});
  },
);
