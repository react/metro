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

import type {Dependency, Module, TransformInputOptions} from '../../types';

import CountingSet from '../../../lib/CountingSet';
import baseJSBundle from '../baseJSBundle';
import createModuleIdFactory from 'metro-config/private/defaults/createModuleIdFactory';

const path = require('node:path');

const {objectContaining} = expect;

const polyfill: Module<> = {
  path: '/polyfill',
  dependencies: new Map(),
  inverseDependencies: new CountingSet(),
  output: [
    {
      type: 'js/script',
      data: {code: '__d(function() {/* code for polyfill */});', lineCount: 1},
    },
  ],
  getSource: () => Buffer.from('polyfill-source'),
};

const fooModule: Module<> = {
  path: '/root/foo',
  dependencies: new Map([
    [
      './bar',
      {
        absolutePath: '/root/bar',
        data: {
          data: {asyncType: null, isESMImport: false, locs: [], key: './bar'},
          name: './bar',
        },
      },
    ],
  ]),
  inverseDependencies: new CountingSet(),
  output: [
    {
      type: 'js/module',
      data: {
        code: '__d(function() {/* code for foo */});',
        map: [],
        lineCount: 1,
      },
    },
  ],
  getSource: () => Buffer.from('foo-source'),
};

const barModule: Module<> = {
  path: '/root/bar',
  dependencies: new Map(),
  inverseDependencies: new CountingSet(['/root/foo']),
  output: [
    {
      type: 'js/module',
      data: {
        code: '__d(function() {/* code for bar */});',
        map: [],
        lineCount: 1,
      },
    },
  ],
  getSource: () => Buffer.from('bar-source'),
};

const nonAsciiModule: Module<> = {
  path: '/root/%30.бундл.Øಚ😁AA/src/?/foo=bar/#.js',
  dependencies: new Map(),
  inverseDependencies: new CountingSet(),
  output: [
    {
      type: 'js/module',
      data: {
        code: '__d(function() {/* code for ascii file with non ascii characters: %30.бундл.Øಚ😁AA */});',
        map: [],
        lineCount: 1,
      },
    },
  ],
  getSource: () => Buffer.from('bar-source'),
};

const getRunModuleStatement = jest.fn(
  (moduleId: number | string, globalPrefix: string) =>
    `require(${JSON.stringify(moduleId)});`,
);

const transformOptions: TransformInputOptions = {
  customTransformOptions: {},
  dev: true,
  minify: true,
  platform: 'web',
  type: 'module',
  unstable_transformProfile: 'default',
};

beforeEach(() => {
  jest.clearAllMocks();
});

test('should generate a very simple bundle', () => {
  expect(
    baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
        createModuleId: filePath => path.basename(filePath),
        dev: true,
        getRunModuleStatement,
        globalPrefix: 'customPrefix',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: [],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: 'http://localhost/bundle.map',
        sourceUrl: null,
        getSourceUrl: null,
      },
    ),
  ).toMatchInlineSnapshot(`
    Object {
      "modules": Array [
        Array [
          "foo",
          "__d(function() {/* code for foo */},\\"foo\\",[\\"bar\\"],\\"foo\\");",
        ],
        Array [
          "bar",
          "__d(function() {/* code for bar */},\\"bar\\",null,\\"bar\\");",
        ],
      ],
      "post": "require(\\"foo\\");
    //# sourceMappingURL=http://localhost/bundle.map",
      "pre": "__d(function() {/* code for polyfill */});",
    }
  `);

  expect(getRunModuleStatement).toHaveBeenCalledWith('foo', 'customPrefix');
});

test('should generate a bundle with correct non ascii characters parsing', () => {
  expect(
    baseJSBundle(
      '/root/',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/%30.бундл.Øಚ😁AA/src/?/foo=bar/#.js', nonAsciiModule],
        ]),
        entryPoints: new Set(['/root/%30.бундл.Øಚ😁AA/src/?/foo=bar/#.js']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
        createModuleId: filePath => path.basename(filePath),
        dev: true,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: [],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl:
          'http://localhost/' +
          'root/%30.бундл.Øಚ😁AA/src/?/foo=bar/#.map'
            .split('/')
            .map(segment => encodeURIComponent(segment))
            .join('/'),
        sourceUrl:
          'http://localhost/' +
          'root/%30.бундл.Øಚ😁AA/src/?/foo=bar/#.bundle'
            .split('/')
            .map(segment => encodeURIComponent(segment))
            .join('/'),
        getSourceUrl: null,
      },
    ),
  ).toMatchInlineSnapshot(`
Object {
  "modules": Array [
    Array [
      "#.js",
      "__d(function() {/* code for ascii file with non ascii characters: %30.бундл.Øಚ😁AA */},\\"#.js\\",null,\\"%30.бундл.Øಚ😁AA/src/?/foo=bar/#.js\\");",
    ],
  ],
  "post": "//# sourceMappingURL=http://localhost/root/%2530.%D0%B1%D1%83%D0%BD%D0%B4%D0%BB.%C3%98%E0%B2%9A%F0%9F%98%81AA/src/%3F/foo%3Dbar/%23.map
//# sourceURL=http://localhost/root/%2530.%D0%B1%D1%83%D0%BD%D0%B4%D0%BB.%C3%98%E0%B2%9A%F0%9F%98%81AA/src/%3F/foo%3Dbar/%23.bundle",
  "pre": "__d(function() {/* code for polyfill */});",
}
`);
});

test('should add runBeforeMainModule statements if found in the graph', () => {
  expect(
    baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
        createModuleId: filePath => path.basename(filePath),
        dev: true,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: ['/root/bar', 'non-existent'],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: 'http://localhost/bundle.map',
        sourceUrl: null,
        getSourceUrl: null,
      },
    ).post,
  ).toMatchInlineSnapshot(`
    "require(\\"bar\\");
    require(\\"foo\\");
    //# sourceMappingURL=http://localhost/bundle.map"
  `);
});

test('should handle numeric module ids', () => {
  expect(
    baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        createModuleId: createModuleIdFactory(),
        dev: true,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: ['/root/bar', 'non-existent'],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: 'http://localhost/bundle.map',
        sourceUrl: null,
        getSourceUrl: null,
      },
    ).modules,
  ).toMatchInlineSnapshot(`
    Array [
      Array [
        0,
        "__d(function() {/* code for foo */},0,[1],\\"foo\\");",
      ],
      Array [
        1,
        "__d(function() {/* code for bar */},1,null,\\"bar\\");",
      ],
    ]
  `);
});

test('outputs custom runModule statements', () => {
  expect(
    baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
        createModuleId: filePath => path.basename(filePath),
        dev: true,
        getRunModuleStatement: moduleId =>
          `export default require(${JSON.stringify(moduleId)}).default;`,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: ['/root/bar'],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: null,
        sourceUrl: null,
        getSourceUrl: null,
      },
    ).post,
  ).toMatchInlineSnapshot(`
    "export default require(\\"bar\\").default;
    export default require(\\"foo\\").default;"
  `);
});

test('should add an inline source map to a very simple bundle', () => {
  const bundle = baseJSBundle(
    '/root/foo',
    [polyfill],
    {
      dependencies: new Map([
        ['/root/foo', fooModule],
        ['/root/bar', barModule],
      ]),
      entryPoints: new Set(['/root/foo']),
      transformOptions,
    },
    {
      asyncRequireModulePath: '',
      // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
      createModuleId: filePath => path.basename(filePath),
      dev: true,
      getRunModuleStatement,
      globalPrefix: '',
      includeAsyncPaths: false,
      inlineSourceMap: true,
      modulesOnly: false,
      processModuleFilter: () => true,
      projectRoot: '/root',
      reservedString: '_$$_METRO_',
      runBeforeMainModule: [],
      runModule: true,
      serverRoot: '/root',
      shouldAddToIgnoreList: () => false,
      sourceMapUrl: null,
      sourceUrl: null,
      getSourceUrl: null,
    },
  );
  expect(bundle.post.slice(0, bundle.post.lastIndexOf('base64'))).toEqual(
    'require("foo");\n//# sourceMappingURL=data:application/json;charset=utf-8;',
  );
  expect(
    JSON.parse(
      Buffer.from(
        bundle.post.slice(bundle.post.lastIndexOf('base64') + 7),
        'base64',
      ).toString(),
    ),
  ).toEqual({
    version: 3,
    sections: [
      {
        offset: {line: 1, column: 0},
        map: {
          version: 3,
          sources: ['/root/foo'],
          sourcesContent: ['foo-source'],
          names: [],
          mappings: '',
        },
      },
      {
        offset: {line: 2, column: 0},
        map: {
          version: 3,
          sources: ['/root/bar'],
          sourcesContent: ['bar-source'],
          names: [],
          mappings: '',
        },
      },
    ],
  });
});

test('applies processModuleFilter to the inline source map', () => {
  const bundle = baseJSBundle(
    '/root/foo',
    [polyfill],
    {
      dependencies: new Map([
        ['/root/foo', fooModule],
        ['/root/bar', barModule],
      ]),
      entryPoints: new Set(['/root/foo']),
      transformOptions,
    },
    {
      asyncRequireModulePath: '',
      createModuleId: createModuleIdFactory(),
      dev: true,
      getRunModuleStatement,
      globalPrefix: '',
      includeAsyncPaths: false,
      inlineSourceMap: true,
      modulesOnly: false,
      processModuleFilter: module => module.path !== '/polyfill',
      projectRoot: '/root',
      reservedString: '_$$_METRO_',
      runBeforeMainModule: [],
      runModule: true,
      serverRoot: '/root',
      shouldAddToIgnoreList: () => false,
      sourceMapUrl: null,
      sourceUrl: null,
      getSourceUrl: null,
    },
  );
  // Without the polyfill, foo and bar are the first two lines of the bundle.
  const base64 = bundle.post.slice(bundle.post.lastIndexOf('base64') + 7);
  const map = JSON.parse(Buffer.from(base64, 'base64').toString());
  expect(
    map.sections.map(section => [section.offset.line, section.map.sources[0]]),
  ).toEqual([
    [0, '/root/foo'],
    [1, '/root/bar'],
  ]);
});

test.each([
  [undefined, ['foo-source', 'bar-source']],
  [false, ['foo-source', 'bar-source']],
  [true, [undefined, undefined]],
])(
  'inline source map respects excludeSource: %s',
  (excludeSource, expectedSourcesContent) => {
    const bundle = baseJSBundle(
      '/root/foo',
      [],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        createModuleId: createModuleIdFactory(),
        dev: true,
        excludeSource,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: true,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: [],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: null,
        sourceUrl: null,
        getSourceUrl: null,
      },
    );
    const base64 = bundle.post.slice(bundle.post.lastIndexOf('base64') + 7);
    const map = JSON.parse(Buffer.from(base64, 'base64').toString());
    expect(
      map.sections.map(section => section.map.sourcesContent?.[0]),
    ).toEqual(expectedSourcesContent);
  },
);

test('emits ignoreList and x_google_ignoreList based on shouldAddToIgnoreList', () => {
  const bundle = baseJSBundle(
    '/root/foo',
    [polyfill],
    {
      dependencies: new Map([
        ['/root/foo', fooModule],
        ['/root/bar', barModule],
      ]),
      entryPoints: new Set(['/root/foo']),
      transformOptions,
    },
    {
      asyncRequireModulePath: '',
      // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
      createModuleId: filePath => path.basename(filePath),
      dev: true,
      getRunModuleStatement,
      globalPrefix: '',
      includeAsyncPaths: false,
      inlineSourceMap: true,
      modulesOnly: false,
      processModuleFilter: () => true,
      projectRoot: '/root',
      reservedString: '_$$_METRO_',
      runBeforeMainModule: [],
      runModule: true,
      serverRoot: '/root',
      shouldAddToIgnoreList: () => true,
      sourceMapUrl: null,
      sourceUrl: null,
      getSourceUrl: null,
    },
  );
  expect(bundle.post.slice(0, bundle.post.lastIndexOf('base64'))).toEqual(
    'require("foo");\n//# sourceMappingURL=data:application/json;charset=utf-8;',
  );
  expect(
    JSON.parse(
      Buffer.from(
        bundle.post.slice(bundle.post.lastIndexOf('base64') + 7),
        'base64',
      ).toString(),
    ),
  ).toEqual(
    objectContaining({
      sections: [
        {
          offset: {line: 1, column: 0},
          map: {
            version: 3,
            sources: ['/root/foo'],
            sourcesContent: ['foo-source'],
            names: [],
            mappings: '',
            ignoreList: [0],
            x_google_ignoreList: [0],
          },
        },
        {
          offset: {line: 2, column: 0},
          map: {
            version: 3,
            sources: ['/root/bar'],
            sourcesContent: ['bar-source'],
            names: [],
            mappings: '',
            ignoreList: [0],
            x_google_ignoreList: [0],
          },
        },
      ],
    }),
  );
});

test('does not add polyfills when `modulesOnly` is used', () => {
  expect(
    baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map([
          ['/root/foo', fooModule],
          ['/root/bar', barModule],
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        // $FlowFixMe[incompatible-type] createModuleId assumes numeric IDs - is this too strict?
        createModuleId: filePath => path.basename(filePath),
        dev: true,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: true,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: [],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: 'http://localhost/bundle.map',
        sourceUrl: null,
        getSourceUrl: null,
      },
    ),
  ).toMatchInlineSnapshot(`
    Object {
      "modules": Array [
        Array [
          "foo",
          "__d(function() {/* code for foo */},\\"foo\\",[\\"bar\\"],\\"foo\\");",
        ],
        Array [
          "bar",
          "__d(function() {/* code for bar */},\\"bar\\",null,\\"bar\\");",
        ],
      ],
      "post": "require(\\"foo\\");
    //# sourceMappingURL=http://localhost/bundle.map",
      "pre": "",
    }
  `);
});

test('inlines module ids when unstable_inlineDependencyMap is set', () => {
  const NAME = 'DEP_MAP_RESERVED';
  const ref = `${NAME}[0]`;
  const fooWithRefs: Module<> = {
    ...fooModule,
    output: [
      {
        type: 'js/module',
        data: {
          code: `__d(function(g,r,i,a,m,e,${NAME}){r(${ref})});`,
          map: [],
          lineCount: 1,
        },
      },
    ],
  };

  const bundle = baseJSBundle(
    '/root/foo',
    [polyfill],
    {
      dependencies: new Map([
        ['/root/foo', fooWithRefs],
        ['/root/bar', barModule],
      ]),
      entryPoints: new Set(['/root/foo']),
      transformOptions,
    },
    {
      asyncRequireModulePath: '',
      createModuleId: createModuleIdFactory(),
      dev: false,
      getRunModuleStatement,
      globalPrefix: '',
      includeAsyncPaths: false,
      inlineSourceMap: false,
      modulesOnly: false,
      processModuleFilter: () => true,
      projectRoot: '/root',
      reservedString: '_$$_METRO_',
      runBeforeMainModule: [],
      runModule: true,
      serverRoot: '/root',
      shouldAddToIgnoreList: () => false,
      sourceMapUrl: null,
      sourceUrl: null,
      getSourceUrl: null,
      dependencyMapReservedName: NAME,
      unstable_inlineDependencyMap: true,
    },
  );

  // baseJSBundle pre-assigns sequential ids in graph order: foo=0, bar=1.
  // foo's DEP_MAP_RESERVED[0] resolves to its first dependency (bar => 1),
  // inlined and right-padded; the dependency-map array is dropped.
  expect(bundle.modules).toEqual([
    [0, `__d(function(g,r,i,a,m,e,${NAME}){r(${'1'.padEnd(ref.length)})},0);`],
    [1, '__d(function() {/* code for bar */},1);'],
  ]);
});

const REPLACES_EXPORTS = {
  isESModule: true,
  unstable_loadRunsOnlyRequires: true,
  unstable_mayReplaceRequiredExports: 'during-its-requires',
};

test.each([
  ['an ES module', {isESModule: true}, 'require      (1   )'],
  [
    'an ES module that may replace exports that were required',
    {isESModule: true, unstable_mayReplaceRequiredExports: true},
    'importDefault(1   )',
  ],
  [
    'an ES module that replaces its exports before the modules it requires run other code',
    {...REPLACES_EXPORTS, dependencies: ['/root/inert', '/root/inert-parent']},
    'require      (1   )',
  ],
  [
    'an ES module that replaces its exports and has a dependency that was not resolved',
    {...REPLACES_EXPORTS, dependencies: [null]},
    'require      (1   )',
  ],
  [
    'an ES module that replaces its exports while modules that require each other load',
    {...REPLACES_EXPORTS, dependencies: ['/root/loop-a']},
    'require      (1   )',
  ],
  [
    'an ES module that a function may replace the exports of',
    {
      ...REPLACES_EXPORTS,
      dependencies: ['/root/inert'],
      unstable_mayReplaceRequiredExports: true,
    },
    'importDefault(1   )',
  ],
  [
    'an ES module that replaces its exports after a dependency runs other code',
    {...REPLACES_EXPORTS, dependencies: ['/root/inert', '/root/calls-parent']},
    'importDefault(1   )',
  ],
  [
    'an ES module that replaces its exports and depends on what is not a JS module',
    {...REPLACES_EXPORTS, dependencies: ['/root/asset']},
    'importDefault(1   )',
  ],
  [
    'an ES module that replaces its exports after a dependency requires it',
    {...REPLACES_EXPORTS, dependencies: ['/root/cycle']},
    'importDefault(1   )',
  ],
  [
    'an ES module that replaces its exports after a dependency that is not in the graph',
    {...REPLACES_EXPORTS, dependencies: ['/root/missing']},
    'importDefault(1   )',
  ],
  ['not known to be an ES module', {}, 'importDefault(1   )'],
  ['not in the graph', null, 'importDefault(1   )'],
  ['not a JS module', {type: 'asset'}, 'importDefault(1   )'],
])(
  'reads the default export of a dependency that is %s from %p',
  (_, bar, expected) => {
    const code = (call: string) =>
      `__d(function(global,require,importDefault,a,m,e,d,l){e.x=${call}.default});`;
    // A dependency that was not resolved has no path.
    const dependenciesOn = (paths: ReadonlyArray<?string>) =>
      new Map<string, Dependency>(
        paths.map(path => {
          const name = path ?? 'optional';
          const data = {
            data: {asyncType: null, isESMImport: false, locs: [], key: name},
            name,
          };
          return [name, path != null ? {absolutePath: path, data} : {data}];
        }),
      );
    // A module that bar may depend on.
    const dependencyOfBar = (
      name: string,
      dependencies: ReadonlyArray<string>,
      unstable_loadRunsOnlyRequires?: boolean,
      type: string = 'js/module',
    ): [string, Module<>] => [
      `/root/${name}`,
      {
        ...barModule,
        path: `/root/${name}`,
        dependencies: dependenciesOn(dependencies),
        output: [
          {
            type,
            data: {...barModule.output[0].data, unstable_loadRunsOnlyRequires},
          },
        ],
      },
    ];
    const foo: Module<> = {
      ...fooModule,
      output: [
        {
          type: 'js/module',
          data: {
            code: code('importDefault(d[0])'),
            map: [],
            lineCount: 1,
            unstable_liveDefaultImportCallName: 'importDefault',
          },
        },
      ],
    };
    const bundle = baseJSBundle(
      '/root/foo',
      [polyfill],
      {
        dependencies: new Map<string, Module<>>([
          ['/root/foo', foo],
          ...(bar == null
            ? []
            : [
                [
                  '/root/bar',
                  {
                    ...barModule,
                    dependencies: dependenciesOn(bar.dependencies ?? []),
                    output: [
                      {
                        type: bar.type ?? 'js/module',
                        data: {
                          ...barModule.output[0].data,
                          isESModule: bar.isESModule,
                          unstable_loadRunsOnlyRequires:
                            bar.unstable_loadRunsOnlyRequires,
                          unstable_mayReplaceRequiredExports:
                            bar.unstable_mayReplaceRequiredExports,
                        },
                      },
                    ],
                  },
                ],
              ]),
          ...(bar?.dependencies == null
            ? []
            : [
                dependencyOfBar('inert', [], true),
                dependencyOfBar('inert-parent', ['/root/inert'], true),
                dependencyOfBar('calls', []),
                dependencyOfBar('calls-parent', ['/root/calls'], true),
                dependencyOfBar('cycle', ['/root/bar'], true),
                dependencyOfBar('loop-a', ['/root/loop-b'], true),
                dependencyOfBar('loop-b', ['/root/loop-a'], true),
                dependencyOfBar('asset', [], true, 'asset'),
              ]),
        ]),
        entryPoints: new Set(['/root/foo']),
        transformOptions,
      },
      {
        asyncRequireModulePath: '',
        createModuleId: createModuleIdFactory(),
        dependencyMapReservedName: 'd',
        dev: false,
        getRunModuleStatement,
        globalPrefix: '',
        includeAsyncPaths: false,
        inlineSourceMap: false,
        modulesOnly: false,
        processModuleFilter: () => true,
        projectRoot: '/root',
        reservedString: '_$$_METRO_',
        runBeforeMainModule: [],
        runModule: true,
        serverRoot: '/root',
        shouldAddToIgnoreList: () => false,
        sourceMapUrl: null,
        sourceUrl: null,
        getSourceUrl: null,
        unstable_inlineDependencyMap: true,
      },
    );

    expect(bundle.modules[0][1]).toBe(code(expected).slice(0, -2) + ',0);');
  },
);
