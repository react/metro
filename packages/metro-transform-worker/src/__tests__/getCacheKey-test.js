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

import type {JsTransformerConfig} from '../index';

import {getCacheKey} from '../index';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const baseConfig: JsTransformerConfig = {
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
  minifierConfig: {output: {comments: false}},
  minifierPath: require.resolve('metro-minify-terser'),
  optimizationSizeLimit: 100000,
  publicPath: '/assets',
  unstable_dependencyMapReservedName: null,
  unstable_compactOutput: false,
  unstable_disableModuleWrapping: false,
  unstable_disableNormalizePseudoGlobals: false,
  unstable_allowRequireContext: false,
};

test('varies with unstable_supportsInlineModules', () => {
  expect(
    getCacheKey({...baseConfig, unstable_supportsInlineModules: true}),
  ).not.toBe(getCacheKey(baseConfig));
});

describe('unstable_moduleIRAnalyzers', () => {
  let dir;
  const writeAnalyzer = (name: string, code: string): string => {
    const filePath = path.join(dir, name);
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, code);
    return filePath;
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-analyzers-'));
  });

  afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test('varies with the analyzer names', () => {
    const analyzer = writeAnalyzer('a.js', 'exports.analyze = () => 1;');
    expect(
      getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {a: analyzer}}),
    ).not.toBe(
      getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {b: analyzer}}),
    );
  });

  test('varies with the analyzer contents', () => {
    const one = writeAnalyzer('one/a.js', 'exports.analyze = () => 1;');
    const two = writeAnalyzer('two/a.js', 'exports.analyze = () => 2;');
    expect(
      getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {a: one}}),
    ).not.toBe(
      getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {a: two}}),
    );
  });

  test('does not vary with where the analyzer is', () => {
    const code = 'exports.analyze = () => 1;';
    const one = writeAnalyzer('one/a.js', code);
    const two = writeAnalyzer('two/a.js', code);
    expect(
      getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {a: one}}),
    ).toBe(getCacheKey({...baseConfig, unstable_moduleIRAnalyzers: {a: two}}));
  });
});

describe('babelTransformerPath', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-babel-transformer-'));
  });

  afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  test.each([
    ['a CommonJS module', 'module.exports = {transform, getCacheKey};'],
    [
      'an ES module with a default export',
      'exports.__esModule = true; exports.default = {transform, getCacheKey};',
    ],
    [
      'an ES module with a default and a named export',
      'exports.__esModule = true; exports.default = {transform}; exports.getCacheKey = getCacheKey;',
    ],
    [
      'an ES module whose default export has its own',
      "exports.__esModule = true; exports.default = {transform, getCacheKey}; exports.getCacheKey = () => 'unused';",
    ],
  ])("includes the transformer's own cache key from %s", (_, exportCode) => {
    const babelTransformerPath = path.join(dir, 'transformer.js');
    fs.writeFileSync(
      babelTransformerPath,
      `const transform = () => {};
      const getCacheKey = ({projectRoot}) => 'key for ' + projectRoot;
      ${exportCode}`,
    );

    expect(
      getCacheKey({...baseConfig, babelTransformerPath}, {projectRoot: '/app'}),
    ).toContain('key for /app');
  });
});
