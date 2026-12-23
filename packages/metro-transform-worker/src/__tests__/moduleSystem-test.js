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

import type {JsTransformerConfig, JsTransformOptions} from '../index';

import * as Transformer from '../index';
import {Buffer} from 'node:buffer';

const config: JsTransformerConfig = {
  allowOptionalDependencies: false,
  assetPlugins: [],
  assetRegistryPath: '',
  asyncRequireModulePath: 'asyncRequire',
  babelTransformerPath:
    require.resolve('@react-native/metro-babel-transformer'),
  dynamicDepsInPackages: 'reject',
  enableBabelRCLookup: false,
  enableBabelRuntime: true,
  globalPrefix: '',
  hermesParser: false,
  minifierConfig: {},
  minifierPath: 'metro-minify-terser',
  optimizationSizeLimit: 100000,
  publicPath: '/assets',
  unstable_dependencyMapReservedName: null,
  unstable_compactOutput: false,
  unstable_disableModuleWrapping: false,
  unstable_disableNormalizePseudoGlobals: false,
  unstable_allowRequireContext: false,
};

async function transform(
  code: string,
  options: Partial<JsTransformOptions>,
): Promise<string> {
  const result = await Transformer.transform(
    config,
    __dirname,
    'file.js',
    Buffer.from(code, 'utf8'),
    {
      customTransformOptions: {},
      dev: false,
      experimentalImportSupport: false,
      inlinePlatform: false,
      inlineRequires: false,
      minify: false,
      platform: 'ios',
      type: 'script',
      unstable_transformProfile: 'default',
      ...options,
    },
  );
  // $FlowFixMe[prop-missing] A script's output has code
  return result.output[0].data.code;
}

const LIVE_BINDINGS_GUARD =
  "typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__";

describe.each([[true], [false]])('with dev: %s', dev => {
  test.each([[true], [false], [undefined]])(
    'builds a script for unstable_liveBindings: %s',
    async unstable_liveBindings => {
      expect(
        await transform(`var live = ${LIVE_BINDINGS_GUARD};`, {
          dev,
          unstable_liveBindings,
        }),
      ).toContain(`var live = ${String(unstable_liveBindings === true)};`);
    },
  );
});

test('builds only scripts for the value of unstable_liveBindings', async () => {
  expect(
    await transform(`var live = ${LIVE_BINDINGS_GUARD};`, {
      type: 'module',
      unstable_liveBindings: true,
    }),
  ).toContain(LIVE_BINDINGS_GUARD);
});
