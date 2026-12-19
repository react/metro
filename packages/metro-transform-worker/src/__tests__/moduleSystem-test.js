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
import fs from 'node:fs';
import path from 'node:path';

const moduleSystemPath = require.resolve('metro-runtime/src/polyfills/require');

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

async function transformModuleSystem(
  options: Partial<JsTransformOptions>,
): Promise<string> {
  const result = await Transformer.transform(
    config,
    path.dirname(moduleSystemPath),
    path.basename(moduleSystemPath),
    fs.readFileSync(moduleSystemPath),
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

const SNAPSHOT_DEFAULT_IMPORT =
  'var importedDefault = exports && exports.__esModule ? exports.default : exports;';
const LIVE_DEFAULT_IMPORT =
  'var importedDefault = exports && exports.__esModule ? exports : {';
const SNAPSHOT_FACTORY_CALL =
  'factory(global, metroRequire, metroImportDefault, metroImportAll, moduleObject, moduleObject.exports, dependencyMap);';
const LIVE_FACTORY_CALL =
  'factory(global, metroRequire, metroImportDefault, metroImportAll, moduleObject, moduleObject.exports, dependencyMap, metroLinkExports);';

describe.each([[true], [false]])('with dev: %s', dev => {
  test.each([[false], [undefined]])(
    'builds a module system with no trace of live bindings for unstable_liveBindings: %s',
    async unstable_liveBindings => {
      const code = await transformModuleSystem({dev, unstable_liveBindings});
      expect(code).not.toMatch(/live/i);
      expect(code).toContain(SNAPSHOT_DEFAULT_IMPORT);
      expect(code).toContain(SNAPSHOT_FACTORY_CALL);
      expect(code).toContain(
        'metroRequire.importDefault = metroImportDefault;',
      );
    },
  );

  test('builds a module system for live bindings alone', async () => {
    const code = await transformModuleSystem({
      dev,
      unstable_liveBindings: true,
    });
    expect(code).toContain(LIVE_DEFAULT_IMPORT);
    expect(code).not.toContain(SNAPSHOT_DEFAULT_IMPORT);
    expect(code).toContain(LIVE_FACTORY_CALL);
    expect(code).not.toContain(SNAPSHOT_FACTORY_CALL);
    expect(code).not.toContain('__METRO_LIVE_BINDINGS__');
  });
});

test('builds only scripts for the value of unstable_liveBindings', async () => {
  const code = await transformModuleSystem({
    type: 'module',
    unstable_liveBindings: true,
  });
  expect(code).toContain(
    "typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__",
  );
});
