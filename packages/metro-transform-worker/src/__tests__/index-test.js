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

  expect(result.output[0].data.code).toMatch('exports.a = ++a;');
});

test('inlines live imports with inline requires', async () => {
  // Inline requires must not inline `original`, which is assigned back later.
  const contents = [
    'import M from "./m";',
    'const original = M.connect;',
    'export function restore() { M.connect = original; }',
  ].join('\n');

  const result = await Transformer.transform(
    baseConfig,
    '/root',
    'local/file.js',
    Buffer.from(contents, 'utf8'),
    {
      ...baseTransformOptions,
      experimentalImportSupport: true,
      inlineRequires: true,
      unstable_liveBindings: true,
    },
  );

  const {code} = result.output[0].data;
  expect(code).toContain(
    'var original = _$$_IMPORT_DEFAULT(_dependencyMap[0], "./m").default.connect;',
  );
  expect(code).toContain(
    '_$$_IMPORT_DEFAULT(_dependencyMap[0], "./m").default.connect = original;',
  );
});

test('copies imports from a JSX runtime with unstable_liveBindings, checking them in development', async () => {
  const transform = (dev: boolean) =>
    Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from(
        'import {jsx} from "react/jsx-runtime";\nexport const e = jsx("a", {});',
        'utf8',
      ),
      {
        ...baseTransformOptions,
        dev,
        experimentalImportSupport: true,
        inlineRequires: true,
        nonInlinedRequires: ['react/jsx-runtime'],
        unstable_liveBindings: true,
      },
    );

  const prod = (await transform(false)).output[0].data.code;
  const dev = (await transform(true)).output[0].data.code;
  expect(prod).toContain('var jsx = _reactJsxRuntime.jsx;');
  expect(prod).not.toContain('throw');
  expect(dev).toContain('var jsx = _reactJsxRuntime.jsx;');
  expect(dev).toContain('if (jsx == null) throw');
});

const LIVE_DEFAULT_IMPORT =
  'import M from "./m"; import {n} from "./n"; export {x} from "./m"; M(M, n);';
// With these, Hermes compiles a `require` of a literal module ID to a cached
// lookup.
const CACHED_REQUIRES_CONFIG = {unstable_dependencyMapReservedName: '_$$_DEPS'};
const CACHED_REQUIRES_OPTIONS = {
  customTransformOptions: {unstable_staticHermesOptimizedRequire: true},
  unstable_transformProfile: 'hermes-stable',
};
const LIVE_IMPORT_CALL_NAMES = ['_$$_IMPORT_DEFAULT', '_$$_IMPORT_ALL'];

test.each([
  [
    'with cached requires',
    CACHED_REQUIRES_CONFIG,
    CACHED_REQUIRES_OPTIONS,
    LIVE_IMPORT_CALL_NAMES,
  ],
  [
    'with the option for cached requires as a URL parameter gives it',
    CACHED_REQUIRES_CONFIG,
    {
      ...CACHED_REQUIRES_OPTIONS,
      customTransformOptions: {unstable_staticHermesOptimizedRequire: 'true'},
    },
    LIVE_IMPORT_CALL_NAMES,
  ],
  [
    'not without live bindings',
    CACHED_REQUIRES_CONFIG,
    {...CACHED_REQUIRES_OPTIONS, unstable_liveBindings: false},
    undefined,
  ],
  [
    'not without a Static Hermes module factory',
    CACHED_REQUIRES_CONFIG,
    {},
    undefined,
  ],
  [
    'not without a reserved dependency map name',
    {},
    CACHED_REQUIRES_OPTIONS,
    undefined,
  ],
  // The minifier names the factory's parameters, and may reuse the name of
  // `require`.
  [
    'not when minifying',
    CACHED_REQUIRES_CONFIG,
    {
      ...CACHED_REQUIRES_OPTIONS,
      minify: true,
      unstable_transformProfile: 'default',
    },
    undefined,
  ],
  [
    'not in development',
    CACHED_REQUIRES_CONFIG,
    {...CACHED_REQUIRES_OPTIONS, dev: true},
    undefined,
  ],
])(
  'names the calls that read imports with live bindings: %s',
  async (_, config, options, expected) => {
    const result = await Transformer.transform(
      {...baseConfig, ...config},
      '/root',
      'local/file.js',
      Buffer.from(LIVE_DEFAULT_IMPORT, 'utf8'),
      {
        ...baseTransformOptions,
        dev: false,
        experimentalImportSupport: true,
        unstable_liveBindings: true,
        ...options,
      },
    );

    expect(result.output[0].data.unstable_liveImportCallNames).toEqual(
      expected,
    );
  },
);

const MARKER = "Object.defineProperty(exports, '__esModule', {value: true});";
const MARKED_REASSIGNMENT =
  'module.exports = {}; module.exports.__esModule = true;';
const CALL_THEN_REASSIGNMENT = `${MARKER} f(); ${MARKED_REASSIGNMENT}`;

test.each([
  [
    'an ES module that makes a call before it assigns to module.exports',
    CALL_THEN_REASSIGNMENT,
    CACHED_REQUIRES_OPTIONS,
    {isESModule: true, unstable_mayReplaceRequiredExports: true},
  ],
  [
    'no ES module that only assigns to module.exports',
    `${MARKER} ${MARKED_REASSIGNMENT}`,
    CACHED_REQUIRES_OPTIONS,
    {isESModule: true, unstable_mayReplaceRequiredExports: undefined},
  ],
  [
    'no ES module that keeps its exports',
    `${MARKER} f(); exports.default = 1; module.exports.a = 2;`,
    CACHED_REQUIRES_OPTIONS,
    {isESModule: true, unstable_mayReplaceRequiredExports: undefined},
  ],
  [
    'no module that is not an ES module',
    'f(); module.exports = {};',
    CACHED_REQUIRES_OPTIONS,
    {isESModule: undefined, unstable_mayReplaceRequiredExports: undefined},
  ],
  [
    'no module where requires are not cached',
    CALL_THEN_REASSIGNMENT,
    {},
    {isESModule: true, unstable_mayReplaceRequiredExports: undefined},
  ],
  [
    'an ES module that only requires before it assigns to module.exports',
    `${MARKER} require("./a"); ${MARKED_REASSIGNMENT}`,
    CACHED_REQUIRES_OPTIONS,
    {
      isESModule: true,
      unstable_mayReplaceRequiredExports: 'during-its-requires',
    },
  ],
])(
  'marks %s as replacing exports that may have been required',
  async (_, contents, options, expected) => {
    const result = await Transformer.transform(
      {...baseConfig, ...CACHED_REQUIRES_CONFIG},
      '/root',
      'local/file.js',
      Buffer.from(contents, 'utf8'),
      {
        ...baseTransformOptions,
        dev: false,
        unstable_liveBindings: true,
        ...options,
      },
    );

    const {isESModule, unstable_mayReplaceRequiredExports} =
      result.output[0].data;
    expect({isESModule, unstable_mayReplaceRequiredExports}).toEqual(expected);
  },
);

test.each([
  [
    'dev',
    {dev: true},
    [
      '__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap, _$$_LINK_EXPORTS) {',
      '  "use strict";',
      '',
      '  exports.D = exports.a = void 0;',
      '  _$$_LINK_EXPORTS(_dependencyMap[0], exports, ["a", "D"], ["a", "default"], "./m");',
      '  _$$_LINK_EXPORTS(_dependencyMap[1], exports, "./n");',
      '});',
    ],
  ],
  [
    'minified',
    {dev: false, minify: true},
    [
      '__d(function (g, r, i, a, m, e, d, l) {',
      '  "use strict";',
      '',
      '  e.D = e.a = void 0;',
      '  l(d[0], e, ["a", "D"], ["a", "default"]);',
      '  l(d[1], e);',
      '});',
    ],
  ],
])(
  'passes live re-exports to an eighth factory parameter (%s)',
  async (_, options, expected) => {
    const result = await Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from(
        'export {a, default as D} from "./m";\nexport * from "./n";',
        'utf8',
      ),
      {
        ...baseTransformOptions,
        ...options,
        experimentalImportSupport: true,
        unstable_liveBindings: true,
      },
    );

    expect(result.output[0].data.code).toBe(expected.join('\n'));
    expect(result.dependencies.map(dependency => dependency.name)).toEqual([
      './m',
      './n',
    ]);
  },
);

test.each([
  ['a module that only requires', 'var a = require("./a");', {}, true],
  ['no module that makes a call', 'require("./a")();', {}, undefined],
  [
    'no module where requires are not cached',
    'var a = require("./a");',
    {customTransformOptions: {}},
    undefined,
  ],
])(
  'marks %s as running only requires when it loads',
  async (_, contents, options, expected) => {
    const result = await Transformer.transform(
      {...baseConfig, ...CACHED_REQUIRES_CONFIG},
      '/root',
      'local/file.js',
      Buffer.from(contents, 'utf8'),
      {
        ...baseTransformOptions,
        ...CACHED_REQUIRES_OPTIONS,
        dev: false,
        unstable_liveBindings: true,
        ...options,
      },
    );

    expect(result.output[0].data.unstable_loadRunsOnlyRequires).toBe(expected);
  },
);

const INLINE_MARKER = "Object.defineProperty(exports, '__esModule', {";

test.each([
  [
    'reports an ES module as marked by the module system, without a marker',
    'export const a = 1;',
    {},
    {
      hasInlineMarker: false,
      isESModule: true,
      isMarked: true,
      exportsOwnValues: true,
    },
  ],
  [
    'reports an ES module that may reassign an export once it has loaded',
    'export let a = 1; export function f() { a = 2; }',
    {},
    {
      hasInlineMarker: false,
      isESModule: true,
      isMarked: true,
      mayReassignExports: true,
    },
  ],
  [
    'does not report the exports of a module that re-exports as its own values',
    'export * from "./m";',
    {},
    {hasInlineMarker: false, isESModule: true, isMarked: true},
  ],
  [
    'does not report a module that it compiles to CommonJS',
    'import "./m"; f();',
    {},
    {hasInlineMarker: false, isESModule: undefined, isMarked: undefined},
  ],
  [
    'does not report a module that marks itself',
    `${INLINE_MARKER} value: true }); exports.a = 1;`,
    {},
    {hasInlineMarker: true, isESModule: true, isMarked: undefined},
  ],
  [
    'does not count a module that replaces the exports the module system marks',
    'export const a = 1; module.exports = {};',
    {},
    {hasInlineMarker: false, isESModule: false, isMarked: true},
  ],
  [
    'keeps the marker in an ES module without live bindings',
    'export const a = 1;',
    {unstable_liveBindings: false},
    {hasInlineMarker: true, isESModule: true, isMarked: undefined},
  ],
  [
    'keeps the marker in a module that is not wrapped',
    'export const a = 1;',
    {unstable_disableModuleWrapping: true},
    {hasInlineMarker: true, isESModule: true, isMarked: undefined},
  ],
])(
  'with unstable_liveBindings, %s',
  async (_, contents, overrides, expected) => {
    const {unstable_disableModuleWrapping = false, ...options} = overrides;
    const result = await Transformer.transform(
      {...baseConfig, unstable_disableModuleWrapping},
      '/root',
      'local/file.js',
      Buffer.from(contents, 'utf8'),
      {
        ...baseTransformOptions,
        experimentalImportSupport: true,
        unstable_liveBindings: true,
        ...options,
      },
    );

    const {
      code,
      isESModule,
      unstable_isMarkedByModuleSystem,
      unstable_exportsOwnValues,
      unstable_mayReassignExports,
    } = result.output[0].data;
    // Wrapped or not, as without live bindings.
    expect(code.slice(0, 4)).toBe(
      unstable_disableModuleWrapping ? '"use' : '__d(',
    );
    expect({
      hasInlineMarker: code.includes(INLINE_MARKER),
      isESModule,
      isMarked: unstable_isMarkedByModuleSystem,
      exportsOwnValues: unstable_exportsOwnValues,
      mayReassignExports: unstable_mayReassignExports,
    }).toEqual(expected);
  },
);

test('tells module IR analyzers about unstable_liveBindings', async () => {
  jest.mock(
    'live-bindings-analyzer',
    () => ({analyze: file => file.liveBindings}),
    {virtual: true},
  );

  const transform = (unstable_liveBindings: boolean) =>
    Transformer.transform(
      {
        ...baseConfig,
        unstable_moduleIRAnalyzers: {liveBindings: 'live-bindings-analyzer'},
      },
      '/root',
      'local/file.js',
      Buffer.from('arbitrary(code);', 'utf8'),
      {...baseTransformOptions, unstable_liveBindings},
    );

  expect(
    (await transform(true)).output[0].data.unstable_moduleIRAnalysis,
  ).toEqual({liveBindings: true});
  expect(
    (await transform(false)).output[0].data.unstable_moduleIRAnalysis,
  ).toEqual({liveBindings: false});
});

test.each([
  ['defers a re-export with inline requires', true, [], true],
  ['evaluates a re-export in place without inline requires', false, [], false],
  [
    'evaluates a re-export from a non-inlined require in place',
    true,
    ['./m'],
    false,
  ],
])(
  '%s, with unstable_liveBindings',
  async (_, inlineRequires, nonInlinedRequires, isLazy) => {
    const result = await Transformer.transform(
      baseConfig,
      '/root',
      'local/file.js',
      Buffer.from('export {a, b as c} from "./m";', 'utf8'),
      {
        ...baseTransformOptions,
        experimentalImportSupport: true,
        inlineRequires,
        nonInlinedRequires,
        unstable_liveBindings: true,
      },
    );

    expect(result.output[0].data.code).toContain(
      isLazy
        ? '_$$_LINK_EXPORTS(_dependencyMap[0], ["a", "c"], exports, ["a", "b"], "./m");'
        : '_$$_LINK_EXPORTS(_dependencyMap[0], exports, ["a", "c"], ["a", "b"], "./m");',
    );
  },
);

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

test('defers named `export defer` to the first read of the exports with unstable_liveBindings', async () => {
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
      unstable_liveBindings: true,
    },
  );

  expect(result.output[0].data.code).toBe(
    [
      '__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, _dependencyMap, _$$_LINK_EXPORTS) {',
      '  "use strict";',
      '',
      '  _$$_LINK_EXPORTS(_dependencyMap[0], ["a", "b"], exports, ["a", "default"], "./named");',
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
