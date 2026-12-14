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

jest.mock(
  'parse-only-transformer',
  // Leaves parsing to the worker, which keeps the comments that Babel's
  // normalizeFile removes from a Babel transformer's output.
  () => ({transform: () => ({ast: null})}),
  {virtual: true},
);

import type {JsTransformerConfig, JsTransformOptions} from '../index';
import typeof * as TransformerType from '../index';
import typeof FSType from 'node:fs';

const {
  posixToSystemPath: p,
} = require('metro-resolver/private/__tests__/utils');
const {Buffer} = require('node:buffer');

let fs: FSType;
let Transformer: TransformerType;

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
  minifierConfig: {},
  minifierPath: 'minifyModulePath',
  optimizationSizeLimit: 100000,
  publicPath: '/assets',
  unstable_dependencyMapReservedName: null,
  unstable_compactOutput: false,
  unstable_disableModuleWrapping: false,
  unstable_disableNormalizePseudoGlobals: false,
  unstable_allowRequireContext: false,
};

const releaseOptions: JsTransformOptions = {
  dev: false,
  inlinePlatform: true,
  inlineRequires: true,
  minify: false,
  platform: 'ios',
  type: 'module',
  unstable_transformProfile: 'default',
};

// An inline source map that maps line 1 of `original.js`.
const INLINE_MAP_COMMENT =
  '//# sourceMappingURL=data:application/json;base64,' +
  Buffer.from(
    JSON.stringify({
      version: 3,
      sources: ['original.js'],
      names: [],
      mappings: 'AAAA',
    }),
  ).toString('base64');

beforeEach(() => {
  jest.resetModules();
  jest.mock(
    'node:fs',
    () =>
      new (require('metro-memory-fs'))({
        platform: process.platform === 'win32' ? 'win32' : 'posix',
      }),
  );
  fs = jest.requireMock('node:fs');
  Transformer = require('../');
  // $FlowFixMe[prop-missing] metro-memory-fs has `reset`.
  fs.reset();
  fs.mkdirSync(p('/root/local'), {recursive: true});
});

async function expectSameAsClonedPass(
  config: JsTransformerConfig,
  code: string,
  options: Partial<JsTransformOptions>,
): Promise<string> {
  const transform = (unstable_disableInputAstCloning: boolean) =>
    Transformer.transform(
      {...config, unstable_disableInputAstCloning},
      '/root',
      'local/file.js',
      Buffer.from(code, 'utf8'),
      {...releaseOptions, ...options},
    );
  const uncloned = await transform(true);
  const cloned = await transform(false);
  expect(uncloned.output).toEqual(cloned.output);
  expect(uncloned.dependencies).toEqual(cloned.dependencies);
  // $FlowFixMe[prop-missing] A JS module's output has code.
  return uncloned.output[0].data.code;
}

// Without cloning the input AST, the worker can inline requires without a
// full Babel pass, which a pass over a cloned AST always runs.
test.each([
  ['if (__DEV__) { a(); } else { b(); }', {}],
  ["import {Platform} from 'react-native'; f(Platform.OS);", {}],
  ["const x = require('x'); module.exports = () => x.y;", {}],
  ["import x from 'x'; export const a = () => x;", {}],
  [
    "import x from 'x'; export const a = () => x;",
    {experimentalImportSupport: true},
  ],
  [
    "import x from 'x'; export default () => x;",
    {unstable_memoizeInlineRequires: true},
  ],
  [
    'module.exports = function f(a) { return a + 1; };',
    {inlineRequires: false},
  ],
])('transforms %s as a pass over a cloned AST does', async (code, options) => {
  await expectSameAsClonedPass(baseConfig, code, options);
});

test.each([
  [`if (__DEV__) {}\nf();\n${INLINE_MAP_COMMENT}`],
  ['if (__DEV__) {}\nf();\n//# sourceMappingURL=file.js.map'],
  // Babel reads an external source map only when there is no inline one, so
  // the first pass leaves the external comment for the second.
  [
    `if (__DEV__) {}\nf();\n//# sourceMappingURL=file.js.map\n${INLINE_MAP_COMMENT}`,
  ],
])(
  'removes the sourceMappingURL comments of %s as a pass over a cloned AST does',
  async code => {
    const output = await expectSameAsClonedPass(
      {...baseConfig, babelTransformerPath: 'parse-only-transformer'},
      code,
      {},
    );
    expect(output).not.toContain('sourceMappingURL');
  },
);
