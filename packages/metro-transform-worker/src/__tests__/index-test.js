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

jest
  .mock('../utils/getMinifier', () => {
    const minifier = jest.fn(({code, map, config}) => {
      const trimmed = config.output.comments
        ? code
        : code.replace('/*#__PURE__*/', '');
      return {
        code: trimmed.replace('arbitrary(code)', 'minified(code)'),
        map,
      };
    });
    return () => minifier;
  })
  .mock('metro-transform-plugins', () => ({
    ...jest.requireActual('metro-transform-plugins'),
    inlinePlugin: () => ({}),
    constantFoldingPlugin: () => ({}),
  }))
  .mock('metro-minify-terser');

import type {JsTransformerConfig, JsTransformOptions} from '../index';
import typeof * as TransformerType from '../index';
import type {
  BabelTransformer,
  BabelTransformerArgs,
} from 'metro-babel-transformer';
import typeof FSType from 'node:fs';

const {
  posixToSystemPath: p,
} = require('metro-resolver/private/__tests__/utils');
const {vlqMapFromBabelDecodedMap} = require('metro-source-map');
const {Buffer} = require('node:buffer');
const path = require('node:path');

const babelTransformerPath =
  require.resolve('@react-native/metro-babel-transformer');

const HEADER_DEV =
  '__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {';
const HEADER_PROD = '__d(function (g, r, i, a, m, e, d) {';

let fs: FSType;
let Transformer: TransformerType;

const baseConfig: JsTransformerConfig = {
  allowOptionalDependencies: false,
  assetPlugins: [],
  assetRegistryPath: '',
  asyncRequireModulePath: 'asyncRequire',
  babelTransformerPath,
  dynamicDepsInPackages: 'reject',
  enableBabelRCLookup: false,
  enableBabelRuntime: true,
  globalPrefix: '',
  hermesParser: false,
  minifierConfig: {output: {comments: false}},
  minifierPath: 'minifyModulePath',
  optimizationSizeLimit: 100000,
  publicPath: '/assets',
  unstable_dependencyMapReservedName: null,
  unstable_compactOutput: false,
  unstable_disableModuleWrapping: false,
  unstable_disableNormalizePseudoGlobals: false,
  unstable_allowRequireContext: false,
};

const baseTransformOptions: JsTransformOptions = {
  dev: true,
  inlinePlatform: false,
  inlineRequires: false,
  minify: false,
  platform: 'ios',
  type: 'module',
  unstable_transformProfile: 'default',
};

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
  // $FlowFixMe[prop-missing] Cannot call `fs.reset` because property `reset` is missing in  module `fs`
  fs.reset();

  fs.mkdirSync(p('/root/local'), {recursive: true});
});

test('transforms a simple script', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('someReallyArbitrary(code)', 'utf8'),
    {...baseTransformOptions, type: 'script'},
  );

  expect(result.output[0].type).toBe('js/script');
  expect(result.output[0].data.code).toBe(
    [
      '(function (global) {',
      '  someReallyArbitrary(code);',
      "})(typeof globalThis !== 'undefined' ? globalThis : typeof global !== 'undefined' ? global : typeof window !== 'undefined' ? window : this);",
    ].join('\n'),
  );
  expect(result.output[0].data.map).toMatchSnapshot();
  expect(result.output[0].data.functionMap).toMatchSnapshot();
  expect(result.dependencies).toEqual([]);
});

test('transforms a simple module', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code)', 'utf8'),
    baseTransformOptions,
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toBe(
    [HEADER_DEV, '  arbitrary(code);', '});'].join('\n'),
  );
  expect(result.output[0].data.map).toMatchSnapshot();
  expect(result.output[0].data.functionMap).toMatchSnapshot();
  expect(result.dependencies).toEqual([]);
});

test('uses the indexed watch folder path for asset URLs', async () => {
  fs.mkdirSync(p('/root/external'), {recursive: true});
  fs.writeFileSync(p('/root/external/test.mp4'), 'asset data');

  const result = await Transformer.transform(
    baseConfig,
    p('/root'),
    'external/test.mp4',
    Buffer.from('asset data'),
    {
      ...baseTransformOptions,
      type: 'asset',
    },
    '[metro-watchFolders]/1/test.mp4',
  );

  expect(result.output[0].data.code).toContain(
    '"httpServerLocation": "/assets/[metro-watchFolders]/1"',
  );
  expect(result.output[0].data.unstable_assetUrlPath).toBe(
    '[metro-watchFolders]/1/test.mp4',
  );
});

test('reports the project-relative URL path of an asset given no URL path', async () => {
  fs.mkdirSync(p('/root/external'), {recursive: true});
  fs.writeFileSync(p('/root/external/test.mp4'), 'asset data');

  const result = await Transformer.transform(
    baseConfig,
    p('/root'),
    'external/test.mp4',
    Buffer.from('asset data'),
    {
      ...baseTransformOptions,
      type: 'asset',
    },
  );

  expect(result.output[0].data.code).toContain(
    '"httpServerLocation": "/assets/external"',
  );
  expect(result.output[0].data.unstable_assetUrlPath).toBe('external/test.mp4');
});

test('transforms a module with dependencies', async () => {
  const contents = [
    '"use strict";',
    'require("./a");',
    'arbitrary(code);',
    'const b = require("b");',
    'import c from "./c";',
  ].join('\n');

  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    baseTransformOptions,
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toBe(
    [
      HEADER_DEV,
      '  "use strict";',
      '',
      '  var _interopRequireDefault = require(_dependencyMap[0], "@babel/runtime/helpers/interopRequireDefault");',
      '  var _c = _interopRequireDefault(require(_dependencyMap[1], "./c"));',
      '  require(_dependencyMap[2], "./a");',
      '  arbitrary(code);',
      '  var b = require(_dependencyMap[3], "b");',
      '});',
    ].join('\n'),
  );
  expect(result.output[0].data.map).toMatchSnapshot();
  expect(result.output[0].data.functionMap).toMatchSnapshot();
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/interopRequireDefault',
    },
    {data: expect.objectContaining({asyncType: null}), name: './c'},
    {data: expect.objectContaining({asyncType: null}), name: './a'},
    {data: expect.objectContaining({asyncType: null}), name: 'b'},
  ]);
});

test('transforms an es module with asyncToGenerator', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('export async function test() {}', 'utf8'),
    baseTransformOptions,
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toMatchSnapshot();
  const map = result.output[0].data.map;
  expect(typeof map.mappings).toBe('string');
  expect(map.mappings.length).toBeGreaterThan(0);
  expect(result.output[0].data.functionMap).toMatchSnapshot();
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/interopRequireDefault',
    },
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/asyncToGenerator',
    },
  ]);
});

test('transforms async generators', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('export async function* test() { yield "ok"; }', 'utf8'),
    baseTransformOptions,
  );

  expect(result.output[0].data.code).toMatchSnapshot();
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/interopRequireDefault',
    },
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/awaitAsyncGenerator',
    },
    {
      data: expect.objectContaining({asyncType: null}),
      name: '@babel/runtime/helpers/wrapAsyncGenerator',
    },
  ]);
});

test('transforms import/export syntax when experimental flag is on', async () => {
  const contents = ['import c from "./c";'].join('\n');

  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    {...baseTransformOptions, experimentalImportSupport: true},
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toBe(
    [
      HEADER_DEV,
      '  "use strict";',
      '',
      '  var c = _$$_IMPORT_DEFAULT(_dependencyMap[0], "./c");',
      '});',
    ].join('\n'),
  );
  expect(result.output[0].data.map).toMatchSnapshot();
  expect(result.output[0].data.functionMap).toMatchSnapshot();
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({
        asyncType: null,
      }),
      name: './c',
    },
  ]);
});

test('gives exports live bindings with unstable_liveBindings', async () => {
  const contents = 'export let a = 1;\na++;';

  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    {
      ...baseTransformOptions,
      experimentalImportSupport: true,
      unstable_liveBindings: true,
    },
  );

  expect(result.output[0].data.code).toMatch(
    /Object\.defineProperty\(exports, "a", \{[^]*return a;/,
  );
});

test.each([
  [
    'an ES module',
    'export default 42;',
    'js',
    {experimentalImportSupport: true},
    true,
  ],
  [
    'ESM compiled to CommonJS',
    'Object.defineProperty(exports, "__esModule", {value: true}); exports.default = 42;',
    'js',
    {},
    true,
  ],
  ['CommonJS with no dependencies', 'module.exports = 42;', 'js', {}, false],
  [
    'CommonJS reading __DEV__',
    'var node = {}; if (__DEV__) { node.hash = "abc"; } module.exports = node;',
    'js',
    {},
    false,
  ],
  [
    'CommonJS reading a global',
    'module.exports = global.Shared;',
    'js',
    {},
    undefined,
  ],
  [
    'CommonJS with a dependency',
    "module.exports = require('./esm');",
    'js',
    {},
    undefined,
  ],
  ['a script', 'doStuff();', 'js', {type: 'script'}, undefined],
  ['JSON', '{"foo": 1}', 'json', {}, false],
  [
    'JSON with an __esModule key',
    '{"__esModule": true}',
    'json',
    {},
    undefined,
  ],
])(
  'isESModule for %s',
  async (_name, contents, extension, options, expected) => {
    const result = await Transformer.transform(
      baseConfig,
      '/root',
      `local/file.${extension}`,
      Buffer.from(contents, 'utf8'),
      {...baseTransformOptions, ...options},
    );

    expect(result.output[0].data.isESModule).toBe(expected);
  },
);

test('defers `import defer` to uses of the namespace', async () => {
  const contents = [
    'import defer * as ns from "./dep";',
    'export function read() {',
    '  return ns.value;',
    '}',
  ].join('\n');

  const result = await Transformer.transform(
    {
      ...baseConfig,
      babelTransformerPath: require.resolve('metro-babel-transformer'),
      hermesParser: true,
    },
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    {
      ...baseTransformOptions,
      experimentalImportSupport: true,
    },
  );

  expect(result.output[0].data.code).toContain(
    'return _$$_IMPORT_ALL(_dependencyMap[0], "./dep").value;',
  );
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({asyncType: null, isESMImport: true}),
      name: './dep',
    },
  ]);
});

test.each([[false], [true]])(
  'does not treat `import defer` as optional when used in a try block (inlineRequires: %s)',
  async inlineRequires => {
    const contents = [
      'import defer * as ns from "./dep";',
      'export function read() {',
      '  try {',
      '    return ns.value;',
      '  } catch {}',
      '}',
    ].join('\n');

    const result = await Transformer.transform(
      {
        ...baseConfig,
        allowOptionalDependencies: true,
        babelTransformerPath: require.resolve('metro-babel-transformer'),
        hermesParser: true,
      },
      '/root',
      'local/file.js',
      Buffer.from(contents, 'utf8'),
      {
        ...baseTransformOptions,
        experimentalImportSupport: true,
        inlineRequires,
      },
    );

    expect(result.dependencies).toEqual([
      {
        data: expect.not.objectContaining({isOptional: true}),
        name: './dep',
      },
    ]);
  },
);

test('defers `export defer` to reads of the exports', async () => {
  const contents = [
    'export defer {a, default as b} from "./named";',
    'export defer * as ns from "./namespace";',
  ].join('\n');

  const result = await Transformer.transform(
    {
      ...baseConfig,
      babelTransformerPath: require.resolve('metro-babel-transformer'),
      hermesParser: true,
    },
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    {
      ...baseTransformOptions,
      experimentalImportSupport: true,
    },
  );

  expect(result.output[0].data.code).toBe(
    [
      HEADER_DEV,
      '  "use strict";',
      '',
      "  Object.defineProperty(exports, '__esModule', {",
      '    value: true',
      '  });',
      '  Object.defineProperty(exports, "a", {',
      '    enumerable: true,',
      '    get: function () {',
      '      return require(_dependencyMap[0], "./named").a;',
      '    }',
      '  });',
      '  Object.defineProperty(exports, "b", {',
      '    enumerable: true,',
      '    get: function () {',
      '      return _$$_IMPORT_DEFAULT(_dependencyMap[0], "./named");',
      '    }',
      '  });',
      '  Object.defineProperty(exports, "ns", {',
      '    enumerable: true,',
      '    get: function () {',
      '      return _$$_IMPORT_ALL(_dependencyMap[1], "./namespace");',
      '    }',
      '  });',
      '});',
    ].join('\n'),
  );
  expect(result.dependencies).toEqual([
    {
      data: expect.objectContaining({asyncType: null, isESMImport: true}),
      name: './named',
    },
    {
      data: expect.objectContaining({asyncType: null, isESMImport: true}),
      name: './namespace',
    },
  ]);
});

test('does not add "use strict" on non-modules', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'node_modules/local/file.js',
    Buffer.from('module.exports = {};', 'utf8'),
    {...baseTransformOptions, experimentalImportSupport: true},
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toBe(
    [HEADER_DEV, '  module.exports = {};', '});'].join('\n'),
  );
});

function mockBabelTransformer(): JestMockFn<
  [BabelTransformerArgs],
  ReturnType<BabelTransformer['transform']>,
> {
  const actual = jest.requireActual<BabelTransformer>(babelTransformerPath);
  const transform = jest.fn(actual.transform);
  jest.doMock(babelTransformerPath, () => ({...actual, transform}));
  return transform;
}

test("passes Metro's own Babel runtime when enableBabelRuntime is true", async () => {
  const babelTransform = mockBabelTransformer();
  const {version} = jest.requireActual<{version: string, ...}>(
    require.resolve('@babel/runtime/package.json', {
      paths: [path.dirname(require.resolve('metro-runtime/package.json'))],
    }),
  );

  await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code)', 'utf8'),
    baseTransformOptions,
  );

  expect(babelTransform.mock.calls[0][0].options).toMatchObject({
    babelRuntimeModuleName: 'metro:babel-runtime',
    babelRuntimeVersion: version,
  });
});

test.each([false, '7.25.0'])(
  "does not pass Metro's own Babel runtime when enableBabelRuntime is %p",
  async enableBabelRuntime => {
    const babelTransform = mockBabelTransformer();

    await Transformer.transform(
      {...baseConfig, enableBabelRuntime},
      '/root',
      'local/file.js',
      Buffer.from('arbitrary(code)', 'utf8'),
      baseTransformOptions,
    );

    const {options} = babelTransform.mock.calls[0][0];
    expect(options).not.toHaveProperty('babelRuntimeModuleName');
    expect(options).not.toHaveProperty('babelRuntimeVersion');
  },
);

test.each([
  [true, true],
  [false, false],
  [undefined, false],
])(
  'with unstable_supportsInlineModules: %s, passes supportsInlineModules: %s to the Babel transformer',
  async (unstable_supportsInlineModules, expected) => {
    const babelTransform = mockBabelTransformer();

    await Transformer.transform(
      {...baseConfig, unstable_supportsInlineModules},
      '/root',
      'local/file.js',
      Buffer.from('arbitrary(code)', 'utf8'),
      baseTransformOptions,
    );

    expect(babelTransform.mock.calls[0][0].options.supportsInlineModules).toBe(
      expected,
    );
  },
);

test('preserves require() calls when module wrapping is disabled', async () => {
  const contents = ['require("./c");'].join('\n');

  const result = await Transformer.transform(
    {
      ...baseConfig,
      unstable_disableModuleWrapping: true,
    },
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    baseTransformOptions,
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toBe('require("./c");');
});

test('reports filename when encountering unsupported dynamic dependency', async () => {
  const contents = [
    'require("./a");',
    'let a = arbitrary(code);',
    'const b = require(a);',
  ].join('\n');

  try {
    await Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from(contents, 'utf8'),
      baseTransformOptions,
    );
    throw new Error('should not reach this');
  } catch (error) {
    expect(error.message).toMatchSnapshot();
  }
});

test('supports dynamic dependencies from within `node_modules`', async () => {
  expect(
    (
      await Transformer.transform(
        {
          ...baseConfig,
          dynamicDepsInPackages: 'throwAtRuntime',
        },
        '/root',
        'node_modules/foo/bar.js',
        Buffer.from('require(foo.bar);', 'utf8'),
        baseTransformOptions,
      )
    ).output[0].data.code,
  ).toBe(
    [
      HEADER_DEV,
      '  (function (line) {',
      "    throw new Error('Dynamic require defined at line ' + line + '; not supported by Metro');",
      '  })(1);',
      '});',
    ].join('\n'),
  );
});

test('minifies the code correctly', async () => {
  expect(
    (
      await Transformer.transform(
        baseConfig,
        '/root',
        'local/file.js',
        Buffer.from('arbitrary(code);', 'utf8'),
        {...baseTransformOptions, minify: true},
      )
    ).output[0].data.code,
  ).toBe([HEADER_PROD, '  minified(code);', '});'].join('\n'));
});

test('minifies a JSON file', async () => {
  expect(
    (
      await Transformer.transform(
        baseConfig,
        '/root',
        'local/file.json',
        Buffer.from('arbitrary(code);', 'utf8'),
        {...baseTransformOptions, minify: true},
      )
    ).output[0].data.code,
  ).toBe(
    [
      '__d(function(global, require, _importDefaultUnused, _importAllUnused, module, exports, _dependencyMapUnused) {',
      '  module.exports = minified(code);;',
      '});',
    ].join('\n'),
  );
});

test('does not wrap a JSON file when disableModuleWrapping is enabled', async () => {
  expect(
    (
      await Transformer.transform(
        {
          ...baseConfig,
          unstable_disableModuleWrapping: true,
        },
        '/root',
        'local/file.json',
        Buffer.from('arbitrary(code);', 'utf8'),
        baseTransformOptions,
      )
    ).output[0].data.code,
  ).toBe('module.exports = arbitrary(code);;');
});

test('uses a reserved dependency map name and prevents it from being minified', async () => {
  const result = await Transformer.transform(
    {...baseConfig, unstable_dependencyMapReservedName: 'THE_DEP_MAP'},
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: true},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (g, r, i, a, m, e, THE_DEP_MAP) {
      minified(code);
    });"
  `);
});

test('emits a compact VlqMap for both the non-minified and minified paths', async () => {
  const source = Buffer.from(
    [
      'function foo(aaa, bbb) {',
      '  const ccc = aaa + bbb;',
      '  return ccc * 2;',
      '}',
      'export default function entry(items) {',
      '  return items.map(x => x.value).filter(Boolean);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  // Non-minified path encodes VLQ straight from Babel's decoded map.
  const devResult = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    source,
    {...baseTransformOptions, experimentalImportSupport: true},
  );
  // Minified path encodes VLQ from the minifier's decoded map.
  const minifiedResult = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    source,
    {
      ...baseTransformOptions,
      dev: false,
      minify: true,
      experimentalImportSupport: true,
    },
  );

  for (const result of [devResult, minifiedResult]) {
    const map = result.output[0].data.map;
    expect(typeof map.mappings).toBe('string');
    expect(map.mappings.length).toBeGreaterThan(0);
    expect(Array.isArray(map.names)).toBe(true);
  }
});

test("uses the minifier's decoded map, if it has one, without reading `map`", async () => {
  const decodedMap = {
    mappings: [[[0, 0, 0, 0, 0] as [number, number, number, number, number]]],
    names: ['arbitrary'],
  };
  jest
    .requireMock('../utils/getMinifier')()
    .mockImplementationOnce(() => ({
      code: 'minified(code);',
      decodedMap,
      // $FlowFixMe[unsafe-getters-setters]
      get map() {
        throw new Error('Expected the decoded map to be used');
      },
    }));

  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: true},
  );

  expect(result.output[0].data.map).toEqual(
    vlqMapFromBabelDecodedMap(decodedMap, [1, 'minified(code);'.length]),
  );
});

test('throws if the reserved dependency map name appears in the input', async () => {
  await expect(
    Transformer.transform(
      {...baseConfig, unstable_dependencyMapReservedName: 'THE_DEP_MAP'},
      '/root',
      'local/file.js',
      Buffer.from(
        'arbitrary(code); /* the code is not allowed to mention THE_DEP_MAP, even in a comment */',
        'utf8',
      ),
      {...baseTransformOptions, dev: false, minify: true},
    ),
  ).rejects.toThrowErrorMatchingInlineSnapshot(
    `"Source code contains the reserved string \`THE_DEP_MAP\` at character offset 55"`,
  );
});

test.each([
  ['local/file.js', 'arbitrary(_$$_METRO_MODULE_ID);', 10],
  ['local/file.js', "arbitrary('_$$_METRO_UNUSED');", 11],
  ['local/file.js', 'arbitrary(code); /* _$$_METRO_UNUSED */', 20],
  ['local/file.json', '{"key": "_$$_METRO_UNUSED"}', 9],
])(
  'throws if the reserved string appears in %s: %s',
  async (filename, code, offset) => {
    await expect(
      Transformer.transform(
        baseConfig,
        '/root',
        filename,
        Buffer.from(code, 'utf8'),
        baseTransformOptions,
      ),
    ).rejects.toThrow(
      `Source code contains the reserved string \`_$$_METRO_\` at character offset ${offset}`,
    );
  },
);

test('throws if the reserved string appears in a JSON file of type asset', async () => {
  await expect(
    Transformer.transform(
      baseConfig,
      '/root',
      'local/file.json',
      Buffer.from('{"key": "_$$_METRO_UNUSED"}', 'utf8'),
      {...baseTransformOptions, type: 'asset'},
    ),
  ).rejects.toThrow(
    'Source code contains the reserved string `_$$_METRO_` at character offset 9',
  );
});

test('does not check the contents of an asset for reserved strings', async () => {
  const contents = '_$$_METRO_UNUSED THE_DEP_MAP';
  fs.writeFileSync(p('/root/local/test.mp4'), contents);

  const result = await Transformer.transform(
    {...baseConfig, unstable_dependencyMapReservedName: 'THE_DEP_MAP'},
    p('/root'),
    'local/test.mp4',
    Buffer.from(contents, 'utf8'),
    {...baseTransformOptions, type: 'asset'},
  );

  expect(result.output[0].data.code).not.toContain('_$$_METRO_UNUSED');
});

test('allows disabling the normalizePseudoGlobals pass when minifying', async () => {
  const result = await Transformer.transform(
    {...baseConfig, unstable_disableNormalizePseudoGlobals: true},
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: true},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
      minified(code);
    });"
  `);
});

describe('unstable_moduleIRAnalyzers', () => {
  beforeEach(() => {
    jest.mock(
      'call-analyzer',
      () => ({
        analyze: file => {
          const calls = [];
          require('metro/private/ModuleGraph/worker/visitDependencyUses').default(
            file,
            {
              visitCall: (path, dep) => calls.push(dep.name),
              visitOther: () => {},
              visitNonAnalyzableRequire: () => {},
            },
          );
          return calls;
        },
      }),
      {virtual: true},
    );
    jest.mock(
      'size-analyzer',
      () => ({analyze: file => file.sourceCode.length}),
      {
        virtual: true,
      },
    );
  });

  const config = {
    ...baseConfig,
    unstable_moduleIRAnalyzers: {
      calls: 'call-analyzer',
      size: 'size-analyzer',
    },
  };

  test.each([
    ['dev', baseTransformOptions],
    ['minified', {...baseTransformOptions, dev: false, minify: true}],
  ])('stores each analyzer result for a module (%s)', async (_, options) => {
    const source = "require('foo')(); require('bar').baz();";
    const result = await Transformer.transform(
      config,
      '/root',
      'local/file.js',
      Buffer.from(source, 'utf8'),
      options,
    );
    expect(result.output[0].data.unstable_moduleIRAnalysis).toEqual({
      calls: ['foo'],
      size: source.length,
    });
  });

  test('does not run on scripts', async () => {
    const result = await Transformer.transform(
      config,
      '/root',
      'local/file.js',
      Buffer.from("require('foo')();", 'utf8'),
      {...baseTransformOptions, type: 'script'},
    );
    expect(result.output[0].data).not.toHaveProperty(
      'unstable_moduleIRAnalysis',
    );
  });

  test('does not run on JSON files', async () => {
    const result = await Transformer.transform(
      config,
      '/root',
      'local/file.json',
      Buffer.from('{"a": 1}', 'utf8'),
      baseTransformOptions,
    );
    expect(result.output[0].data).not.toHaveProperty(
      'unstable_moduleIRAnalysis',
    );
  });

  test('adds nothing to the output without analyzers', async () => {
    const result = await Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from("require('foo')();", 'utf8'),
      baseTransformOptions,
    );
    expect(result.output[0].data).not.toHaveProperty(
      'unstable_moduleIRAnalysis',
    );
  });
});

test('allows emitting compact code when not minifying', async () => {
  const result = await Transformer.transform(
    {...baseConfig, unstable_compactOutput: true},
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: false},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(
    `"__d(function(global,require,_$$_IMPORT_DEFAULT,_$$_IMPORT_ALL,module,exports,_dependencyMap){arbitrary(code);});"`,
  );
});

test('skips minification in Hermes stable transform profile', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {
      ...baseTransformOptions,
      dev: false,
      minify: true,
      unstable_transformProfile: 'hermes-canary',
    },
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
      arbitrary(code);
    });"
  `);
});

test('skips minification in Hermes canary transform profile', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('arbitrary(code);', 'utf8'),
    {
      ...baseTransformOptions,
      dev: false,
      minify: true,
      unstable_transformProfile: 'hermes-canary',
    },
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
      arbitrary(code);
    });"
  `);
});

test('counts all line endings correctly', async () => {
  const transformStr = (str: string) =>
    Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from(str, 'utf8'),
      {...baseTransformOptions, dev: false, minify: false},
    );

  const differentEndingsResult = await transformStr(
    'one\rtwo\r\nthree\nfour\u2028five\u2029six',
  );

  const standardEndingsResult = await transformStr(
    'one\ntwo\nthree\nfour\nfive\nsix',
  );

  expect(differentEndingsResult.output[0].data.lineCount).toEqual(
    standardEndingsResult.output[0].data.lineCount,
  );
});

test('outputs comments when `minify: false`', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('/*#__PURE__*/arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: false},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap) {
      /*#__PURE__*/arbitrary(code);
    });"
  `);
});

test('omits comments when `minify: true`', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('/*#__PURE__*/arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: true},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (g, r, i, a, m, e, d) {
      minified(code);
    });"
  `);
});

test('allows outputting comments when `minify: true`', async () => {
  const result = await Transformer.transform(
    {...baseConfig, minifierConfig: {output: {comments: true}}},
    '/root',
    'local/file.js',
    Buffer.from('/*#__PURE__*/arbitrary(code);', 'utf8'),
    {...baseTransformOptions, dev: false, minify: true},
  );
  expect(result.output[0].data.code).toMatchInlineSnapshot(`
    "__d(function (g, r, i, a, m, e, d) {
      /*#__PURE__*/minified(code);
    });"
  `);
});

test('preserves ESM for tree-shake analysis and finalizes selected exports', async () => {
  const passthroughTransformerPath =
    require.resolve('./fixtures/passthroughTransformer');
  const result = await Transformer.transform(
    {...baseConfig, babelTransformerPath: passthroughTransformerPath},
    '/root',
    'local/file.js',
    Buffer.from(
      [
        'import {dep} from "./dep";',
        'export const foo = dep + 1;',
        'export const bar = dep + 2;',
      ].join('\n'),
      'utf8',
    ),
    {
      ...baseTransformOptions,
      dev: false,
      minify: false,
      unstable_treeShake: true,
    },
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toContain('export const foo');
  expect(result.output[0].data.code).toContain('export const bar');
  expect(result.output[0].data.code).not.toContain('__d(function');
  expect(result.moduleSyntax?.isESModule).toBe(true);
  expect(result.dependencies).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: './dep',
        data: expect.objectContaining({
          importBindings: [{type: 'named', name: 'dep'}],
        }),
      }),
    ]),
  );

  const moduleSyntax = result.moduleSyntax;
  expect(moduleSyntax).toBeDefined();
  if (moduleSyntax == null) {
    throw new Error('Expected moduleSyntax metadata to be present');
  }

  const finalized = await Transformer.finalizeModule(
    result.output[0].data.code,
    moduleSyntax,
    {
      usedExports: {type: 'named', names: ['foo']},
      filename: 'local/file.js',
      compact: true,
      reexportDemandBySource: {},
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: moduleSyntax.parserPlugins,
    },
  );

  expect(finalized.code).toContain('__d(function');
  expect(finalized.code).toContain('exports.foo=');
  expect(finalized.code).not.toContain('exports.bar=');
});

test('does not defer CJS modules when tree-shake mode is enabled', async () => {
  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from('const x = require("./dep"); module.exports = x;', 'utf8'),
    {
      ...baseTransformOptions,
      dev: false,
      minify: false,
      unstable_treeShake: true,
    },
  );

  expect(result.output[0].type).toBe('js/module');
  expect(result.output[0].data.code).toContain('__d(function');
  expect(result.output[0].data.code).toContain('require(_dependencyMap[0])');
  expect(result.moduleSyntax).toBeUndefined();
});

test('narrows export-star during finalization when demand is proven', async () => {
  const finalized = await Transformer.finalizeModule(
    'export * from "./dep";',
    {
      directExportNames: [],
      exports: [{source: './dep', type: 'reExportAll'}],
      isESModule: true,
      parserPlugins: ['flow'],
    },
    {
      usedExports: {type: 'named', names: ['foo']},
      filename: 'local/file.js',
      compact: true,
      reexportDemandBySource: {'./dep': ['foo']},
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow'],
    },
  );

  expect(finalized.code).toContain('./dep');
  expect(finalized.code).toContain('exports.foo=');
  expect(finalized.code).not.toContain('for(');
});

test('keeps export-star during finalization when demand is not proven', async () => {
  const finalized = await Transformer.finalizeModule(
    'export * from "./dep";',
    {
      directExportNames: [],
      exports: [{source: './dep', type: 'reExportAll'}],
      isESModule: true,
      parserPlugins: ['flow'],
    },
    {
      usedExports: {type: 'named', names: ['foo']},
      filename: 'local/file.js',
      compact: true,
      reexportDemandBySource: null,
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow'],
    },
  );

  expect(finalized.code).toContain('./dep');
  expect(finalized.code).toContain('for(');
});

test('replaces export-star with an import when none of its names are used', async () => {
  const finalized = await Transformer.finalizeModule(
    'export * from "./dep";',
    {
      directExportNames: [],
      exports: [{source: './dep', type: 'reExportAll'}],
      isESModule: true,
      parserPlugins: ['flow'],
    },
    {
      usedExports: {type: 'named', names: ['foo']},
      filename: 'local/file.js',
      compact: true,
      reexportDemandBySource: {},
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow'],
    },
  );

  expect(finalized.code).toContain('./dep');
  expect(finalized.code).not.toContain('for(');
});

test('finalizes with the import/export plugin of a custom worker', async () => {
  const importExportPlugin = jest.fn((_babel: unknown, _options: unknown) => ({
    visitor: {
      ExportNamedDeclaration(path: $FlowFixMe) {
        path.replaceWithSourceString('customLowering()');
      },
    },
  }));
  const finalized = await Transformer.finalizeModule(
    'export const foo = 1;',
    {
      directExportNames: ['foo'],
      exports: [{localName: 'foo', name: 'foo', type: 'named'}],
      isESModule: true,
      parserPlugins: ['flow'],
    },
    {
      usedExports: {type: 'all'},
      filename: 'local/file.js',
      compact: true,
      reexportDemandBySource: null,
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      liveBindings: true,
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow'],
    },
    {unstable_importExportPlugin: importExportPlugin},
  );

  expect(finalized.code).toContain('customLowering()');
  expect(finalized.code).not.toContain('exports.foo');
  expect(importExportPlugin.mock.calls[0][1]).toEqual({
    importAll: '_$$_IMPORT_ALL',
    importDefault: '_$$_IMPORT_DEFAULT',
    liveBindings: true,
    resolve: false,
  });
});

describe('unstable_transformESModule', () => {
  const transformSource = (code: string) =>
    Transformer.unstable_transformESModule(
      {
        ast: require('@babel/parser').parse(code, {sourceType: 'unambiguous'}),
        code,
        filename: 'local/file.js',
        functionMap: null,
        type: 'js/module',
      },
      baseConfig,
      {...baseTransformOptions, dev: false, unstable_treeShake: true},
    );

  test('matches the output of transform for an ES module', async () => {
    const code = 'import {a} from "./a"; export const b = a;';
    const expected = await Transformer.transform(
      {
        ...baseConfig,
        babelTransformerPath:
          require.resolve('./fixtures/passthroughTransformer'),
      },
      '/root',
      'local/file.js',
      Buffer.from(code, 'utf8'),
      {
        ...baseTransformOptions,
        dev: false,
        unstable_treeShake: true,
      },
    );
    const actual = transformSource(code);

    expect(actual?.output[0].data.code).toBe(expected.output[0].data.code);
    expect(actual?.moduleSyntax).toEqual(expected.moduleSyntax);
    expect(actual?.dependencies.map(dep => dep.name)).toEqual(['./a']);
  });

  test('returns null for a CommonJS module', () => {
    expect(transformSource('module.exports = require("./a");')).toBe(null);
  });
});

describe('import() parsed as ImportExpression', () => {
  let createImportExpressions = false;

  beforeEach(() => {
    jest.resetModules();
    // Constant folding drops side-effect-free expressions, so use the real one.
    jest.doMock('metro-transform-plugins', () =>
      jest.requireActual('metro-transform-plugins'),
    );
    jest.doMock(babelTransformerPath, () => ({
      transform({filename, plugins, src}: BabelTransformerArgs) {
        const {parseSync, transformFromAstSync} = require('@babel/core');
        const ast = parseSync(src, {
          babelrc: false,
          configFile: false,
          filename,
          parserOpts: {createImportExpressions},
          sourceType: 'module',
        });
        return transformFromAstSync(ast, src, {
          ast: true,
          babelrc: false,
          cloneInputAst: false,
          code: false,
          configFile: false,
          filename,
          plugins,
        });
      },
    }));
    Transformer = require('../');
  });

  test.each([
    ['dev', {...baseTransformOptions, dev: true}],
    [
      'prod with inlineRequires',
      {...baseTransformOptions, dev: false, inlineRequires: true},
    ],
  ])('transforms identically: %s', async (_, transformOptions) => {
    const source = [
      'import a from "a";',
      'export async function load() {',
      '  if ((import("./b"), true)) {',
      '    return import("./c").then(m => [a, m]);',
      '  }',
      '}',
    ].join('\n');
    const transform = () =>
      Transformer.transform(
        baseConfig,
        '/root',
        'local/file.js',
        Buffer.from(source, 'utf8'),
        transformOptions,
      );

    createImportExpressions = false;
    const callExpressionResult = await transform();
    createImportExpressions = true;
    const importExpressionResult = await transform();

    expect(callExpressionResult.dependencies).toContainEqual(
      expect.objectContaining({name: './b'}),
    );
    expect(importExpressionResult).toEqual(callExpressionResult);
  });
});
