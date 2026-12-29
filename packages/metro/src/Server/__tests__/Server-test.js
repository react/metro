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

import type {Graph} from '../../DeltaBundler/Graph';
import type {
  Dependency,
  Module,
  Options,
  ReadOnlyGraph,
  ResolvedDependency,
  TransformResultDependency,
} from '../../DeltaBundler/types';
import type {
  ImportBinding,
  ReexportBinding,
} from '../../ModuleGraph/worker/collectDependencies';
import type {InputConfigT} from 'metro-config';

import ResourceNotFoundError from '../../IncrementalBundler/ResourceNotFoundError';
import CountingSet from '../../lib/CountingSet';
import {mergeConfig} from 'metro-config';
import {posixToSystemPath as p} from 'metro-resolver/private/__tests__/utils';
// $FlowFixMe[untyped-import]
import MockRequest from 'mock-req';
// $FlowFixMe[untyped-import]
import MockResponse from 'mock-res';
import nullthrows from 'nullthrows';

const {
  getDefaultConfig: {getDefaultValues},
} = require('metro-config');
const path = require('node:path');

jest
  .mock('jest-worker', () => ({}))
  .mock('fs')
  .mock('../../Bundler')
  .mock('../../DeltaBundler')
  .mock('../../node-haste/DependencyGraph')
  .mock('metro-core/src/Logger');

const mockConsoleError = jest
  .spyOn(console, 'error')
  .mockImplementation(() => {});
const mockConsoleWarn = jest
  .spyOn(console, 'warn')
  .mockImplementation(() => {});

const NativeDate = global.Date;

describe('processRequest', () => {
  let Bundler;
  let Server;
  let dependencies: Map<string, Module<>>;
  let fs;
  let getPrependedScripts;
  let DeltaBundler;

  let buildGraph;
  let getDelta;
  let getDependencyGraph;
  let getDynamicRoots;
  let getTransformFn;
  let getResolveDependencyFn;
  let getAsset;
  let getAssetsSerializer;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    global.Date = NativeDate;

    buildGraph = jest.fn();
    getDelta = jest.fn();
    getDependencyGraph = jest.fn();
    getTransformFn = jest.fn();
    getResolveDependencyFn = jest.fn();
    getAsset = jest.fn();
    getAssetsSerializer = jest.fn().mockResolvedValue([]);

    let i = 0;
    jest.doMock('node:crypto', () => ({
      ...jest.requireActual('node:crypto'),
      randomBytes: jest.fn().mockImplementation(() => `XXXXX-${i++}`),
    }));

    jest.doMock('../../Assets', () => ({
      ...jest.requireActual('../../Assets'),
      getAsset,
    }));

    getPrependedScripts = jest.fn();
    jest.doMock('../../lib/getPrependedScripts', () => getPrependedScripts);

    jest.doMock('../../lib/transformHelpers', () => ({
      ...jest.requireActual('../../lib/transformHelpers'),
      getTransformFn,
      getResolveDependencyFn,
    }));

    const mockFs = new (require('metro-memory-fs'))({
      platform: process.platform === 'win32' ? 'win32' : 'posix',
    });
    jest.doMock('fs', () => mockFs);
    jest.doMock('node:fs', () => mockFs);

    Bundler = require('../../Bundler').default;
    jest
      .spyOn(Bundler.prototype, 'getDependencyGraph')
      .mockImplementation(getDependencyGraph);
    getDynamicRoots = jest.fn().mockReturnValue([]);
    jest
      .spyOn(Bundler.prototype, 'getDynamicRoots')
      .mockImplementation(getDynamicRoots);

    fs = mockFs;

    DeltaBundler = require('../../DeltaBundler').default;
    jest
      .spyOn(DeltaBundler.prototype, 'buildGraph')
      .mockImplementation(buildGraph);
    jest.spyOn(DeltaBundler.prototype, 'getDelta').mockImplementation(getDelta);

    jest.doMock('../../DeltaBundler/Serializers/getAssets', () => ({
      __esModule: true,
      default: getAssetsSerializer,
    }));

    Server = require('../../Server').default;
  });

  afterEach(() => {
    expect(mockConsoleWarn).not.toHaveBeenCalled();
    expect(mockConsoleError).not.toHaveBeenCalled();
  });

  let server;

  const config = mergeConfig(getDefaultValues(p('/')), {
    projectRoot: p('/root'),
    watchFolders: [p('/root')],
    resolver: {blockList: []},
    cacheVersion: '',
    serializer: {
      getRunModuleStatement: moduleId =>
        `require(${JSON.stringify(moduleId)});`,
      polyfillModuleNames: [],
      getModulesRunBeforeMainModule: () => ['InitializeCore'],
      isThirdPartyModule: module => module.path === p('/root/foo.js'),
    },

    reporter: require('../../lib/reporting').nullReporter,
    server: {
      rewriteRequestUrl: jest.fn().mockImplementation(requrl => {
        const rewritten = requrl.replace(/__REMOVE_THIS_WHEN_REWRITING__/g, '');
        if (rewritten !== requrl) {
          return rewritten + '&TEST_URL_WAS_REWRITTEN=true';
        }
        return requrl;
      }),
    },
    symbolicator: {
      customizeFrame: ({file}) => {
        if (file === p('/root/foo.js')) {
          return {collapse: true};
        }
        return null;
      },
      customizeStack: (stack, extraData) => {
        return stack.map(frame => {
          return {
            ...frame,
            ...extraData,
            wasCollapsedBefore: frame.collapse === true ? true : undefined,
          };
        });
      },
    },
  } as InputConfigT);

  const makeRequest = (
    requrl: string,
    options?: ?Readonly<{
      method?: string,
      headers?: Readonly<{[key: string]: string}>,
      data?: string,
    }>,
  ) =>
    new Promise<$FlowFixMe>((resolve, reject) => {
      const {data, method, headers, ...reqOptions} = options ?? {};
      const actualMethod = method ?? (data != null ? 'POST' : 'GET');
      const req = new MockRequest({
        url: requrl,
        method: actualMethod,
        headers: {...headers, host: 'localhost:8081'},
        ...reqOptions,
      });
      req.socket = {};
      if (data != null) {
        req.write(data);
        req.end();
      }
      const res: $FlowFixMe = new MockResponse(() => {
        resolve(res);
      });
      res.on('error', reject);
      server.processRequest(req, res, reject);
    });

  beforeEach(() => {
    const currentGraphs = new Set<ReadOnlyGraph<>>();
    buildGraph.mockImplementation(
      async (
        entryPoints: ReadonlyArray<string>,
        options: Options<>,
        resolverOptions: unknown,
        otherOptions: unknown,
      ) => {
        dependencies = new Map<string, Module<>>([
          [
            p('/root/mybundle.js'),
            {
              path: p('/root/mybundle.js'),
              dependencies: new Map<string, Dependency>([
                [
                  'foo',
                  {
                    absolutePath: p('/root/foo.js'),
                    data: {
                      data: {
                        asyncType: null,
                        isESMImport: false,
                        key: 'foo',
                        locs: [],
                      },
                      name: 'foo',
                    },
                  },
                ],
              ]),
              inverseDependencies: new CountingSet<string>([]),
              getSource: () => Buffer.from('code-mybundle'),
              output: [
                {
                  type: 'js/module',
                  data: {
                    code: '__d(function() {entry();});',
                    lineCount: 1,
                    map: [[1, 16, 1, 0]],
                  },
                },
              ],
            },
          ],
        ]);
        if (!options.shallow) {
          dependencies.set(p('/root/foo.js'), {
            path: p('/root/foo.js'),
            dependencies: new Map(),
            inverseDependencies: new CountingSet([p('/root/mybundle.js')]),
            getSource: () => Buffer.from('code-foo'),
            output: [
              {
                type: 'js/module',
                data: {
                  code: '__d(function() {foo();});',
                  lineCount: 1,
                  map: [[1, 16, 1, 0]],
                  functionMap: {names: ['<global>'], mappings: 'AAA'},
                },
              },
            ],
          });
        }

        // NOTE: The real buildGraph returns a mutable Graph instance, but we
        // mock out all of the code paths that depend on this so we can use this
        // simpler interface instead.
        const graph: ReadOnlyGraph<> = {
          entryPoints: new Set([p('/root/mybundle.js')]),
          dependencies,
          transformOptions: options.transformOptions,
        };
        currentGraphs.add(graph);

        return graph;
      },
    );
    getDelta.mockImplementation(
      async (graph: Graph<>, {reset}: {reset: boolean, ...}) => {
        if (!currentGraphs.has(graph)) {
          throw new Error('Graph not found');
        }

        return {
          added: reset ? dependencies : new Map<string, Module<>>(),
          modified: new Map<string, Module<>>(),
          deleted: new Set<string>(),
          reset,
        };
      },
    );

    getPrependedScripts.mockReturnValue(
      Promise.resolve([
        {
          path: 'require-js',
          dependencies: new Map<string, Module<>>(),
          getSource: () => Buffer.from('code-require'),
          output: [
            {
              type: 'js/script',
              data: {
                code: 'function () {require();}',
                lineCount: 1,
                map: [],
              },
            },
          ],
        },
      ]),
    );

    getDependencyGraph.mockReturnValue(
      Promise.resolve({
        getHasteMap: jest.fn().mockReturnValue({on: jest.fn()}),
        load: jest.fn(() => Promise.resolve()),
        getWatcher: jest.fn(() => ({})),
        doesFileExist: jest.fn().mockReturnValue(true),
        getOrComputeSha1: jest.fn(() => Promise.resolve({sha1: 'abcdef'})),
      }),
    );

    server = new Server(config);

    getTransformFn.mockReturnValue(() => {});
    getResolveDependencyFn.mockReturnValue(
      (a: string, b: TransformResultDependency) => ({
        type: 'sourceFile',
        filePath: path.resolve(a, `${b.name}.js`),
      }),
    );

    fs.realpath = jest.fn((file, cb) => {
      cb?.(null, p('/root/foo.js'));
    });
  });

  test.each(['?', '//&'])(
    'returns JS bundle source on request of *.bundle (delimiter: %s)',
    async delimiter => {
      const response = await makeRequest(
        `mybundle.bundle${delimiter}runModule=true`,
        null,
      );

      expect(response._getString()).toEqual(
        [
          'function () {require();}',
          '__d(function() {entry();},0,[1],"mybundle.js");',
          '__d(function() {foo();},1,null,"foo.js");',
          'require(0);',
          '//# sourceMappingURL=http://localhost:8081/mybundle.map?runModule=true',
          '//# sourceURL=http://localhost:8081/mybundle.bundle//&runModule=true',
        ].join('\n'),
      );
    },
  );

  test.each([
    {enabled: false, dev: false, lazy: false, shallow: false},
    {enabled: true, dev: true, lazy: false, shallow: false},
    {enabled: true, dev: false, lazy: true, shallow: false},
    {enabled: true, dev: false, lazy: false, shallow: true},
    {
      enabled: true,
      dev: false,
      lazy: false,
      shallow: false,
      unstable_moduleIRAnalyzers: {analyzer: '/analyzer.js'},
    },
  ])(
    'skips deferred transforms for direct graph builds with %j',
    async ({enabled, dev, lazy, shallow, unstable_moduleIRAnalyzers}) => {
      server = new Server(
        mergeConfig(config, {
          transformer: {
            unstable_treeShake: enabled,
            unstable_moduleIRAnalyzers,
          },
        }),
      );
      const {graph} = await server.unstable_buildGraphForSerialization({
        ...Server.DEFAULT_BUNDLE_OPTIONS,
        entryFile: 'mybundle.js',
        platform: null,
        dev,
        lazy,
        shallow,
      });
      expect(graph.transformOptions.unstable_treeShake).toBeUndefined();
      expect(graph.dependencies).toBe(dependencies);
      expect(Bundler.prototype.finalizeModule).not.toHaveBeenCalled();
    },
  );

  test('tree-shaking eliminates unused re-export chain modules in bundle output', async () => {
    const treeShakeConfig = mergeConfig(config, {
      transformer: {unstable_treeShake: true},
    });

    type TestExportBinding =
      | {type: 'named', name: string, localName: string}
      | {type: 'default', localName: ?string}
      | {type: 'reExportNamed', name: string, as: string, source: string}
      | {type: 'reExportAll', source: string}
      | {type: 'reExportNamespace', as: string, source: string};

    const makeResolvedDependency = ({
      absolutePath,
      importBindings,
      name,
      reexportBindings,
    }: {
      absolutePath: string,
      importBindings?: ReadonlyArray<ImportBinding>,
      name: string,
      reexportBindings?: ReadonlyArray<ReexportBinding>,
    }): ResolvedDependency => ({
      absolutePath,
      data: {
        data: {
          asyncType: null,
          importBindings,
          isESMImport: true,
          key: name,
          locs: [],
          reexportBindings,
        },
        name,
      },
    });

    const makeEsmModule = ({
      code,
      deps,
      directExportNames,
      exports,
      inverseDependencies,
      path,
    }: {
      code: string,
      deps: ReadonlyArray<[string, Dependency]>,
      directExportNames: ReadonlyArray<string>,
      exports: ReadonlyArray<TestExportBinding>,
      inverseDependencies: ReadonlyArray<string>,
      path: string,
    }): Module<> => ({
      dependencies: new Map(deps),
      getSource: () => Buffer.from(code),
      inverseDependencies: new CountingSet(inverseDependencies),
      moduleSyntax: {
        directExportNames,
        exports,
        isESModule: true,
        parserPlugins: ['flow'] as ReadonlyArray<string | [string, unknown]>,
      },
      output: [
        {
          type: 'js/module',
          data: {
            code,
            lineCount: 1,
            map: [],
          },
        },
      ],
      path,
      sideEffects: false,
      sideEffectsRoot: '/root',
    });

    buildGraph.mockImplementation(
      async (
        entryPoints: ReadonlyArray<string>,
        options: Options<>,
        resolverOptions: unknown,
        otherOptions: unknown,
      ) => {
        dependencies = new Map<string, Module<>>([
          [
            '/root/mybundle.js',
            makeEsmModule({
              code: 'import {x} from "./barrel"; console.log(x);',
              deps: [
                [
                  './barrel',
                  makeResolvedDependency({
                    absolutePath: '/root/barrel.js',
                    importBindings: [{name: 'x', type: 'named'}],
                    name: './barrel',
                  }),
                ],
              ],
              directExportNames: [],
              exports: [],
              inverseDependencies: [],
              path: '/root/mybundle.js',
            }),
          ],
          [
            '/root/barrel.js',
            makeEsmModule({
              code: 'export {x} from "./leaf"; export {y} from "./dead";',
              deps: [
                [
                  './leaf',
                  makeResolvedDependency({
                    absolutePath: '/root/leaf.js',
                    name: './leaf',
                    reexportBindings: [
                      {as: 'x', name: 'x', type: 'reExportNamed'},
                    ],
                  }),
                ],
                [
                  './dead',
                  makeResolvedDependency({
                    absolutePath: '/root/dead.js',
                    name: './dead',
                    reexportBindings: [
                      {as: 'y', name: 'y', type: 'reExportNamed'},
                    ],
                  }),
                ],
              ],
              directExportNames: [],
              exports: [
                {as: 'x', name: 'x', source: './leaf', type: 'reExportNamed'},
                {as: 'y', name: 'y', source: './dead', type: 'reExportNamed'},
              ],
              inverseDependencies: ['/root/mybundle.js'],
              path: '/root/barrel.js',
            }),
          ],
          [
            '/root/leaf.js',
            makeEsmModule({
              code: 'export const x = 1;',
              deps: [],
              directExportNames: ['x'],
              exports: [{localName: 'x', name: 'x', type: 'named'}],
              inverseDependencies: ['/root/barrel.js'],
              path: '/root/leaf.js',
            }),
          ],
          [
            '/root/dead.js',
            makeEsmModule({
              code: 'export const y = 2;',
              deps: [],
              directExportNames: ['y'],
              exports: [{localName: 'y', name: 'y', type: 'named'}],
              inverseDependencies: ['/root/barrel.js'],
              path: '/root/dead.js',
            }),
          ],
        ]);

        return {
          entryPoints: new Set(['/root/mybundle.js']),
          dependencies,
          transformOptions: options.transformOptions,
        };
      },
    );

    const finalizeModuleSpy = jest
      .spyOn(Bundler.prototype, 'finalizeModule')
      .mockImplementation(
        async (transformResultKey, moduleCode, moduleSyntax, options) => ({
          code: `__d(function(){/* finalized:${options.filename} */});`,
          lineCount: 1,
          map: [],
        }),
      );

    server = new Server(treeShakeConfig);

    const {code: bundle, map} = await server.build({
      ...Server.DEFAULT_BUNDLE_OPTIONS,
      dev: false,
      entryFile: 'mybundle.js',
      minify: false,
      platform: null,
    });

    expect(bundle).toContain('finalized:/root/mybundle.js');
    expect(bundle).toContain('finalized:/root/barrel.js');
    expect(bundle).toContain('finalized:/root/leaf.js');
    expect(bundle).not.toContain('finalized:/root/dead.js');
    const sources = JSON.parse(map).sections.flatMap(
      section => section.map.sources,
    );
    expect(sources).toContain('/root/leaf.js');
    expect(sources).not.toContain('/root/dead.js');
    expect(finalizeModuleSpy).toHaveBeenCalled();
  });

  test('returns JS bundle without the initial require() call', async () => {
    const response = await makeRequest('mybundle.bundle?runModule=false', null);

    expect(response._getString()).toEqual(
      [
        'function () {require();}',
        '__d(function() {entry();},0,[1],"mybundle.js");',
        '__d(function() {foo();},1,null,"foo.js");',
        '//# sourceMappingURL=http://localhost:8081/mybundle.map?runModule=false',
        '//# sourceURL=http://localhost:8081/mybundle.bundle//&runModule=false',
      ].join('\n'),
    );
  });

  test('returns Last-Modified header on request of *.bundle', () => {
    return makeRequest('mybundle.bundle?runModule=true').then(response => {
      expect(response.getHeader('Last-Modified')).toBeDefined();
    });
  });

  test('returns build info headers on request of *.bundle', async () => {
    const response = await makeRequest('mybundle.bundle?runModule=true');

    expect(response.getHeader('X-Metro-Files-Changed-Count')).toEqual('3');
  });

  test('returns Content-Length header on request of *.bundle', () => {
    return makeRequest('mybundle.bundle?runModule=true').then(response => {
      expect(response.getHeader('Content-Length')).toEqual(
        '' + Buffer.byteLength(response._getString()),
      );
    });
  });

  test('returns Content-Location header on request of *.bundle', () => {
    return makeRequest('mybundle.bundle?runModule=true').then(response => {
      expect(response.getHeader('Content-Location')).toEqual(
        'http://localhost:8081/mybundle.bundle//&runModule=true',
      );
    });
  });

  test('returns 404 on request of *.bundle when resource does not exist', async () => {
    fs.realpath = jest.fn((file, cb: $FlowFixMe) =>
      cb(new ResourceNotFoundError('unknown.bundle')),
    );

    return makeRequest('unknown.bundle?runModule=true').then(response => {
      expect(response.statusCode).toEqual(404);
      expect(response._getString()).toEqual(
        expect.stringContaining('ResourceNotFoundError'),
      );
    });
  });

  test('returns 304 on request of *.bundle when if-modified-since equals Last-Modified', async () => {
    const response = await makeRequest('mybundle.bundle?runModule=true');
    const lastModified = response.getHeader('Last-Modified');

    global.Date = class {
      constructor() {
        return new NativeDate('2017-07-07T00:10:20.000Z');
      }
      now(): number {
        return NativeDate.now();
      }
    };

    return makeRequest('mybundle.bundle?runModule=true', {
      headers: {'if-modified-since': lastModified},
    }).then(response => {
      expect(response.statusCode).toEqual(304);
    });
  });

  test('returns 200 on request of *.bundle when something changes (ignoring if-modified-since headers)', async () => {
    const response = await makeRequest('mybundle.bundle?runModule=true');
    const lastModified = response.getHeader('Last-Modified');

    getDelta.mockReturnValue(
      Promise.resolve({
        added: new Map<string, Module<>>(),
        modified: new Map<number, string>([
          [0, '__d(function() {entry();},0,[1],"mybundle.js");'],
        ]),
        deleted: new Set<string>(),
        reset: false,
      }),
    );

    global.Date = class {
      constructor() {
        return new NativeDate('2017-07-07T00:10:20.000Z');
      }
      now(): number {
        return NativeDate.now();
      }
    };

    return makeRequest('mybundle.bundle?runModule=true', {
      headers: {'if-modified-since': lastModified},
    }).then(response => {
      expect(response.statusCode).toEqual(200);
      expect(response.getHeader('X-Metro-Files-Changed-Count')).toEqual('1');
    });
  });

  test('supports the `modulesOnly` option', async () => {
    const response = await makeRequest(
      'mybundle.bundle?modulesOnly=true&runModule=false',
      null,
    );

    expect(response._getString()).toEqual(
      [
        '__d(function() {entry();},0,[1],"mybundle.js");',
        '__d(function() {foo();},1,null,"foo.js");',
        '//# sourceMappingURL=http://localhost:8081/mybundle.map?modulesOnly=true&runModule=false',
        '//# sourceURL=http://localhost:8081/mybundle.bundle//&modulesOnly=true&runModule=false',
      ].join('\n'),
    );
  });

  test('support "x-forwarded-host" and "x-forwarded-proto" proxy headers for bundles', async () => {
    const response = await makeRequest(
      'mybundle.bundle?modulesOnly=true&runModule=false&platform=vr',
      {
        headers: {
          'x-forwarded-host': 'forwardedhost.com',
          'x-forwarded-proto': 'https',
        },
      },
    );

    expect(response._getString()).toEqual(
      [
        '__d(function() {entry();},0,[1],"mybundle.js");',
        '__d(function() {foo();},1,null,"foo.js");',
        '//# sourceMappingURL=https://forwardedhost.com/mybundle.map?modulesOnly=true&runModule=false&platform=vr',
        '//# sourceURL=https://forwardedhost.com/mybundle.bundle//&modulesOnly=true&runModule=false&platform=vr',
      ].join('\n'),
    );
  });

  test('supports the `shallow` option', async () => {
    const response = await makeRequest(
      'mybundle.bundle?shallow=true&modulesOnly=true&runModule=false',
      null,
    );

    expect(response._getString()).toEqual(
      [
        '__d(function() {entry();},0,[1],"mybundle.js");',
        '//# sourceMappingURL=http://localhost:8081/mybundle.map?shallow=true&modulesOnly=true&runModule=false',
        '//# sourceURL=http://localhost:8081/mybundle.bundle//&shallow=true&modulesOnly=true&runModule=false',
      ].join('\n'),
    );
  });

  test('should handle DELETE requests on *.bundle', async () => {
    const IncrementalBundler = require('../../IncrementalBundler').default;
    const updateSpy = jest.spyOn(IncrementalBundler.prototype, 'updateGraph');
    const initSpy = jest.spyOn(IncrementalBundler.prototype, 'initializeGraph');

    // When building a bundle for the first time, we expect to create a graph for it.
    await makeRequest('mybundle.bundle', null);
    expect(initSpy).toBeCalledTimes(1);
    expect(updateSpy).not.toBeCalled();

    jest.clearAllMocks();

    // When building again, the graph should already exist and only need an update.
    await makeRequest('mybundle.bundle', null);
    expect(initSpy).not.toBeCalled();
    expect(updateSpy).toBeCalledTimes(1);

    jest.clearAllMocks();

    // `DELETE`ing the bundle evicts its graph data from memory and doesn't trigger init/update.
    const deleteResponse = await makeRequest('mybundle.bundle', {
      method: 'DELETE',
    });
    expect(deleteResponse.statusCode).toBe(204);
    expect(initSpy).not.toBeCalled();
    expect(updateSpy).not.toBeCalled();

    jest.clearAllMocks();

    // Building the bundle again reinitialises the graph.
    await makeRequest('mybundle.bundle');
    expect(initSpy).toBeCalledTimes(1);
    expect(updateSpy).not.toBeCalled();
  });

  test('multiple DELETE requests on *.bundle succeed', async () => {
    await makeRequest('mybundle.bundle', null);
    await makeRequest('mybundle.bundle', {
      method: 'DELETE',
    });
    const secondDeleteResponse = await makeRequest('mybundle.bundle', {
      method: 'DELETE',
    });
    expect(secondDeleteResponse.statusCode).toBe(204);
  });

  test('DELETE succeeds with a nonexistent path', async () => {
    fs.realpath = jest.fn((file, cb: $FlowFixMe) =>
      cb(new ResourceNotFoundError('unknown.bundle')),
    );

    const response = await makeRequest('unknown.bundle?runModule=true', {
      method: 'DELETE',
    });
    expect(response.statusCode).toEqual(204);
  });

  test('DELETE handles errors', async () => {
    const IncrementalBundler = require('../../IncrementalBundler').default;
    jest
      .spyOn(IncrementalBundler.prototype, 'endGraph')
      .mockImplementationOnce(async () => {
        throw new Error('endGraph error');
      });

    await makeRequest('mybundle.bundle', null);
    const response = await makeRequest('mybundle.bundle', {
      method: 'DELETE',
    });

    expect(response.statusCode).toEqual(500);
    expect(response._getJSON()).toEqual({
      errors: [],
      message: expect.any(String),
      type: 'InternalError',
    });
  });

  test('returns sourcemap on request of *.map', async () => {
    const response = await makeRequest('mybundle.map');

    expect(response._getJSON()).toEqual({
      version: 3,
      sections: [
        {
          offset: {line: 0, column: 0},
          map: {
            version: 3,
            sources: ['require-js'],
            sourcesContent: ['code-require'],
            names: [],
            mappings: '',
          },
        },
        {
          offset: {line: 1, column: 0},
          map: {
            version: 3,
            sources: [p('/root/mybundle.js')],
            sourcesContent: ['code-mybundle'],
            names: [],
            mappings: 'gBAAA',
          },
        },
        {
          offset: {line: 2, column: 0},
          map: {
            version: 3,
            sources: [p('/root/foo.js')],
            sourcesContent: ['code-foo'],
            names: [],
            mappings: 'gBAAA',
            x_facebook_sources: [[{mappings: 'AAA', names: ['<global>']}]],
            ignoreList: [0],
            x_google_ignoreList: [0],
          },
        },
      ],
    });
  });

  test('source map request respects `modulesOnly` option', async () => {
    const response = await makeRequest('mybundle.map?modulesOnly=true');

    expect(response._getJSON()).toEqual({
      version: 3,
      sections: [
        {
          offset: {line: 0, column: 0},
          map: {
            version: 3,
            sources: [p('/root/mybundle.js')],
            sourcesContent: ['code-mybundle'],
            names: [],
            mappings: 'gBAAA',
          },
        },
        {
          offset: {line: 1, column: 0},
          map: {
            version: 3,
            sources: [p('/root/foo.js')],
            sourcesContent: ['code-foo'],
            names: [],
            mappings: 'gBAAA',
            x_facebook_sources: [[{mappings: 'AAA', names: ['<global>']}]],
            ignoreList: [0],
            x_google_ignoreList: [0],
          },
        },
      ],
    });
  });

  test.each([
    ['', ['code-require', 'code-mybundle', 'code-foo']],
    ['&excludeSource=false', ['code-require', 'code-mybundle', 'code-foo']],
    ['&excludeSource=true', [undefined, undefined, undefined]],
  ])(
    'inline source map respects `excludeSource` (query: %j)',
    async (query, expectedSourcesContent) => {
      const response = await makeRequest(
        `mybundle.bundle?inlineSourceMap=true${query}`,
      );
      const code: string = response._getString();
      const base64 = code.slice(
        code.indexOf('base64,') + 7,
        code.indexOf('\n', code.indexOf('base64,')),
      );
      const map = JSON.parse(Buffer.from(base64, 'base64').toString());

      expect(
        map.sections.map(section => section.map.sourcesContent?.[0]),
      ).toEqual(expectedSourcesContent);
    },
  );

  test.each([
    ['mybundle.bundle', false],
    ['mybundle.bundle?excludeSource=true', true],
  ])(
    'passes `excludeSource` to a custom serializer (request: %s)',
    async (requestUrl, expectedExcludeSource) => {
      const customSerializer = jest.fn(
        async (..._args: ReadonlyArray<unknown>) => 'code',
      );
      server = new Server(
        mergeConfig(config, {
          serializer: {customSerializer},
        } as InputConfigT),
      );

      await makeRequest(requestUrl);

      expect(customSerializer).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
        expect.objectContaining({excludeSource: expectedExcludeSource}),
      );
    },
  );

  test.each(['code', {code: 'code', map: 'custom map'}])(
    'serves only the code when a custom serializer returns %j',
    async bundle => {
      const processModuleFilter = jest.fn(() => true);
      server = new Server(
        mergeConfig(config, {
          serializer: {
            customSerializer: async () => bundle,
            processModuleFilter,
          },
        }),
      );

      const response = await makeRequest('mybundle.bundle');

      expect(response.statusCode).toBe(200);
      expect(response._getString()).toBe('code');
      expect(processModuleFilter).not.toHaveBeenCalled();
    },
  );

  test('uses the default serializer when an untyped config sets customSerializer to false', async () => {
    const defaultConfig = mergeConfig(config, {});
    Reflect.set(defaultConfig.serializer, 'customSerializer', false);
    server = new Server(defaultConfig);

    const response = await makeRequest('mybundle.bundle');
    expect(response.statusCode).toBe(200);
    expect(response._getString()).toContain('__d(function() {entry();}');

    const {code} = await server.build({
      ...Server.DEFAULT_BUNDLE_OPTIONS,
      entryFile: 'mybundle.js',
      platform: undefined,
    });
    expect(code).toContain('__d(function() {entry();}');
  });

  test('does not rebuild the graph when requesting the sourcemaps after having requested the same bundle', async () => {
    expect((await makeRequest('mybundle.bundle?platform=ios')).statusCode).toBe(
      200,
    );

    buildGraph.mockClear();

    expect((await makeRequest('mybundle.map?platform=ios')).statusCode).toBe(
      200,
    );

    expect(buildGraph.mock.calls.length).toBe(0);
  });

  test('does build a delta when requesting the sourcemaps after having requested the same bundle', async () => {
    expect((await makeRequest('mybundle.bundle?platform=ios')).statusCode).toBe(
      200,
    );

    getDelta.mockClear();

    expect((await makeRequest('mybundle.map?platform=ios')).statusCode).toBe(
      200,
    );

    expect(getDelta.mock.calls.length).toBe(1);
  });

  test('does rebuild the graph when requesting the sourcemaps if the bundle has not been built yet', async () => {
    expect((await makeRequest('mybundle.bundle?platform=ios')).statusCode).toBe(
      200,
    );

    buildGraph.mockClear();
    getDelta.mockClear();

    // request the map of a different bundle
    expect(
      (await makeRequest('mybundle.map?platform=android')).statusCode,
    ).toBe(200);

    expect(buildGraph.mock.calls.length).toBe(1);
  });

  test('passes in the platform param', async () => {
    await makeRequest('index.bundle?platform=ios');

    expect(getTransformFn).toBeCalledWith(
      [p('/root/index.js')],
      expect.any(Bundler),
      expect.any(DeltaBundler),
      expect.any(Object),
      expect.objectContaining({
        platform: 'ios',
      }),
      expect.any(Object),
    );
    expect(getResolveDependencyFn).toBeCalled();

    expect(buildGraph).toBeCalledWith([p('/root/index.js')], {
      lazy: false,
      onProgress: expect.any(Function),
      resolve: expect.any(Function),
      shallow: false,
      transform: expect.any(Function),
      transformOptions: {
        customTransformOptions: {},
        dev: true,
        minify: false,
        platform: 'ios',
        type: 'module',
        unstable_transformProfile: 'default',
      },
      unstable_allowRequireContext: false,
      unstable_enablePackageExports: true,
      unstable_incrementalResolution: false,
    });
  });

  test('sourcePaths=url-server mode', async () => {
    const response = await makeRequest('mybundle.map?sourcePaths=url-server');

    expect(response._getJSON()).toEqual({
      version: 3,
      sections: [
        {
          offset: {line: 0, column: 0},
          map: {
            version: 3,
            sources: ['/require-js'],
            sourcesContent: ['code-require'],
            names: [],
            mappings: '',
          },
        },
        {
          offset: {line: 1, column: 0},
          map: {
            version: 3,
            sources: ['/[metro-project]/mybundle.js'],
            sourcesContent: ['code-mybundle'],
            names: [],
            mappings: 'gBAAA',
          },
        },
        {
          offset: {line: 2, column: 0},
          map: {
            version: 3,
            sources: ['/[metro-project]/foo.js'],
            sourcesContent: ['code-foo'],
            names: [],
            mappings: 'gBAAA',
            x_facebook_sources: [[{mappings: 'AAA', names: ['<global>']}]],
            ignoreList: [0],
            x_google_ignoreList: [0],
          },
        },
      ],
    });
  });

  test('marks the url-server source path of a virtual module', async () => {
    const buildGraphImpl = nullthrows(buildGraph.getMockImplementation());
    buildGraph.mockImplementationOnce(async (...args) => {
      const graph = await buildGraphImpl(...args);
      // A virtual module at the path of a real one.
      dependencies.set('virtual:' + p('/root/foo.js'), {
        ...nullthrows(dependencies.get(p('/root/foo.js'))),
        path: 'virtual:' + p('/root/foo.js'),
        getSource: () => Buffer.from('code-virtual'),
      });
      return graph;
    });

    const response = await makeRequest('mybundle.map?sourcePaths=url-server');

    expect(
      response._getJSON().sections.map(section => section.map.sources),
    ).toEqual([
      ['/require-js'],
      ['/[metro-project]/mybundle.js'],
      ['/[metro-project]/foo.js'],
      ['/[metro-project]/foo.js?virtual=true'],
    ]);
  });

  test('passes in the unstable_transformProfile param', async () => {
    await makeRequest('index.bundle?unstable_transformProfile=hermes-stable');

    expect(getTransformFn).toBeCalledWith(
      [p('/root/index.js')],
      expect.any(Bundler),
      expect.any(DeltaBundler),
      expect.any(Object),
      expect.objectContaining({
        unstable_transformProfile: 'hermes-stable',
      }),
      expect.any(Object),
    );
    expect(getResolveDependencyFn).toBeCalled();

    expect(buildGraph).toBeCalledWith([p('/root/index.js')], {
      lazy: false,
      onProgress: expect.any(Function),
      resolve: expect.any(Function),
      shallow: false,
      transform: expect.any(Function),
      transformOptions: {
        customTransformOptions: {},
        dev: true,
        minify: false,
        platform: null,
        type: 'module',
        unstable_transformProfile: 'hermes-stable',
      },
      unstable_allowRequireContext: false,
      unstable_enablePackageExports: true,
      unstable_incrementalResolution: false,
    });
  });

  test.each(['?', '//&'])(
    'rewrites URLs before bundling (query delimiter: %s)',
    async delimiter => {
      jest.clearAllMocks();

      const response = await makeRequest(
        `mybundle.bundle${delimiter}runModule=true__REMOVE_THIS_WHEN_REWRITING__`,
        null,
      );

      expect(config.server.rewriteRequestUrl).toHaveBeenCalledWith(
        'mybundle.bundle?runModule=true__REMOVE_THIS_WHEN_REWRITING__',
      );

      expect(response._getString()).toEqual(
        [
          'function () {require();}',
          '__d(function() {entry();},0,[1],"mybundle.js");',
          '__d(function() {foo();},1,null,"foo.js");',
          'require(0);',
          '//# sourceMappingURL=http://localhost:8081/mybundle.map?runModule=true&TEST_URL_WAS_REWRITTEN=true',
          '//# sourceURL=http://localhost:8081/mybundle.bundle//&runModule=true&TEST_URL_WAS_REWRITTEN=true',
        ].join('\n'),
      );
    },
  );

  test('does not rebuild the bundle when making concurrent requests', async () => {
    // Delay the response of the buildGraph method.
    const promise1 = makeRequest('index.bundle');
    const promise2 = makeRequest('index.bundle');

    const [result1, result2] = await Promise.all([promise1, promise2]);
    expect(result1._getString()).toEqual(result2._getString());
    expect(result1.getHeader('X-Metro-Files-Changed-Count')).toEqual('3');
    expect(result2.getHeader('X-Metro-Files-Changed-Count')).toEqual('0');

    expect(buildGraph.mock.calls.length).toBe(1);
    expect(getDelta.mock.calls.length).toBe(1);
  });

  describe('/assets endpoint', () => {
    beforeEach(() => {
      jest.useRealTimers();
    });

    test('should serve simple case', async () => {
      getAsset.mockResolvedValue(Promise.resolve('i am image'));

      const response = await makeRequest('/assets/imgs/a.png');
      expect(response._getString()).toBe('i am image');
    });

    test('should parse the platform option', async () => {
      getAsset.mockResolvedValue(Promise.resolve('i am image'));

      const response = await makeRequest('/assets/imgs/a.png?platform=ios');
      expect(response._getString()).toBe('i am image');

      expect(getAsset).toBeCalledWith(
        'imgs/a.png',
        p('/root'),
        [p('/root')],
        'ios',
        expect.any(Array),
        expect.any(Function),
      );
    });

    test('should resolve an indexed watch folder asset path', async () => {
      getAsset.mockResolvedValue(Promise.resolve('i am image'));

      const response = await makeRequest(
        '/assets/[metro-watchFolders]/0/imgs/a.png?platform=ios',
      );
      expect(response._getString()).toBe('i am image');

      expect(getAsset).toBeCalledWith(
        p('/root/imgs/a.png'),
        p('/root'),
        [p('/root')],
        'ios',
        expect.any(Array),
        expect.any(Function),
      );
    });

    test('should resolve a URL-encoded indexed watch folder asset path', async () => {
      getAsset.mockResolvedValue(Promise.resolve('i am image'));

      const response = await makeRequest(
        '/assets/%5Bmetro-watchFolders%5D/0/imgs/a.png?platform=ios',
      );
      expect(response._getString()).toBe('i am image');

      expect(getAsset).toBeCalledWith(
        p('/root/imgs/a.png'),
        p('/root'),
        [p('/root')],
        'ios',
        expect.any(Array),
        expect.any(Function),
      );
    });

    test('should serve range request', async () => {
      const mockData = 'i am image';
      getAsset.mockResolvedValue(mockData);

      const response = await makeRequest('/assets/imgs/a.png?platform=ios', {
        headers: {range: 'bytes=0-3'},
      });

      expect(getAsset).toBeCalledWith(
        'imgs/a.png',
        p('/root'),
        [p('/root')],
        'ios',
        expect.any(Array),
        expect.any(Function),
      );
      expect(response._getString()).toBe(mockData.slice(0, 4));
    });

    test('should return headers in a range request', async () => {
      const mockData = 'i am image';
      getAsset.mockResolvedValue(mockData);

      const response = await makeRequest('/assets/imgs/a.png?platform=ios', {
        headers: {range: 'bytes=0-3'},
      });

      expect(response.getHeader('content-type')).toBe('image/png');
      expect(response.getHeader('accept-ranges')).toBe('bytes');
      expect(response.getHeader('content-length')).toBe('4');
      expect(response.getHeader('content-range')).toBe('bytes 0-3/10');
    });

    test.each([
      // [range, status, Content-Range, body]
      ['bytes=5-', 206, 'bytes 5-9/10', 'image'],
      ['bytes=0-99', 206, 'bytes 0-9/10', 'i am image'],
      ['bytes=-5', 206, 'bytes 5-9/10', 'image'],
      ['bytes=10-', 416, 'bytes */10', ''],
      // Other Range headers are ignored and the whole asset is sent
      ['bytes=5-3', 200, undefined, 'i am image'],
      ['bytes=0-1,3-4', 200, undefined, 'i am image'],
    ])(
      'should answer the range request %s with %i',
      async (range, status, contentRange, body) => {
        getAsset.mockResolvedValue('i am image');

        const response = await makeRequest('/assets/imgs/a.png?platform=ios', {
          headers: {range},
        });

        expect(response.statusCode).toBe(status);
        expect(response.getHeader('content-range')).toBe(contentRange);
        expect(response._getString()).toBe(body);
      },
    );

    test('should return content-type and content-length header for a png asset', async () => {
      const mockData = 'i am image';
      getAsset.mockResolvedValue(mockData);

      const response = await makeRequest('/assets/imgs/a.png?platform=ios');

      expect(response.getHeader('content-type')).toBe('image/png');
      expect(response.getHeader('content-length')).toBe(
        String(Buffer.byteLength(mockData)),
      );
    });

    test('should return content-type and content-length header for an svg asset', async () => {
      const mockData = 'i am image';
      getAsset.mockResolvedValue(mockData);

      const response = await makeRequest('/assets/imgs/a.svg?platform=ios');

      expect(response.getHeader('content-type')).toBe('image/svg+xml');
      expect(response.getHeader('content-length')).toBe(
        String(Buffer.byteLength(mockData)),
      );
    });

    test('should return a charset in the content-type header for a text asset', async () => {
      const mockData = 'ｉ ａｍ ｈｔｍｌ';
      getAsset.mockResolvedValue(mockData);

      const response = await makeRequest('/assets/docs/a.html?platform=ios');

      expect(response.getHeader('content-type')).toBe(
        'text/html; charset=utf-8',
      );
    });

    test("should serve assets files's name contain non-latin letter", async () => {
      getAsset.mockResolvedValue('i am image');

      const response = await makeRequest(
        '/assets/imgs/%2530/%D0%B0%D0%B9%D1%81%D0%B5%D1%82/%C3%98%E0%B2%9A%F0%9F%98%81/%E4%B8%BB%E9%A1%B5/logo.png',
      );
      expect(response._getString()).toBe('i am image');

      expect(getAsset).toBeCalledWith(
        'imgs/%30/айсет/Øಚ😁/主页/logo.png',
        p('/root'),
        [p('/root')],
        null,
        expect.any(Array),
        expect.any(Function),
      );
    });

    test('should use unstable_path if provided', async () => {
      getAsset.mockResolvedValue('i am image');

      const response = await makeRequest('/assets?unstable_path=imgs/a.png');

      expect(response._getString()).toBe('i am image');
    });

    test('should parse the platform option if tacked onto unstable_path', async () => {
      getAsset.mockResolvedValue('i am image');

      const response = await makeRequest(
        '/assets?unstable_path=imgs/a.png?platform=ios',
      );

      expect(getAsset).toBeCalledWith(
        'imgs/a.png',
        p('/root'),
        [p('/root')],
        'ios',
        expect.any(Array),
        expect.any(Function),
      );
      expect(response._getString()).toBe('i am image');
    });

    test('unstable_path can escape from projectRoot', async () => {
      getAsset.mockResolvedValue('i am image');

      const response = await makeRequest(
        '/assets?unstable_path=../otherFolder/otherImage.png',
      );

      expect(getAsset).toBeCalledWith(
        '../otherFolder/otherImage.png',
        p('/root'),
        [p('/root')],
        null,
        expect.any(Array),
        expect.any(Function),
      );
      expect(response._getString()).toBe('i am image');
    });
  });

  describe('source requests', () => {
    beforeEach(() => {
      fs.mkdirSync(p('/root'));
      fs.writeFileSync(
        p('/root/foo.js'),
        '// \u3053\u3093\u306b\u3061\u306f\n',
      );
      fs.writeFileSync(p('/root/logo.png'), 'not really a png');
    });

    test('serves a source file with a utf-8 charset', async () => {
      const response = await makeRequest('/[metro-project]/foo.js');

      expect(response.getHeader('content-type')).toBe(
        'text/javascript; charset=utf-8',
      );
      expect(response._getString()).toBe('// \u3053\u3093\u306b\u3061\u306f\n');
    });

    test('does not add a charset to a binary file', async () => {
      const response = await makeRequest('/[metro-project]/logo.png');

      expect(response.getHeader('content-type')).toBe('image/png');
    });

    test('does not serve a file for a virtual module at its path', async () => {
      // The request is passed on to the next handler, with no error.
      await expect(
        makeRequest('/[metro-project]/foo.js?virtual=true'),
      ).rejects.toBeUndefined();
    });
  });

  describe('build(options)', () => {
    test.each([[false], [true]])(
      'passes `excludeSource: %s` to a custom serializer',
      async excludeSource => {
        const customSerializer = jest.fn(
          async (..._args: ReadonlyArray<unknown>) => 'code',
        );
        server = new Server(
          mergeConfig(config, {
            serializer: {customSerializer},
          } as InputConfigT),
        );

        await server.build({
          ...Server.DEFAULT_BUNDLE_OPTIONS,
          entryFile: 'mybundle.js',
          excludeSource,
          platform: undefined,
        });

        expect(customSerializer).toHaveBeenCalledWith(
          expect.any(String),
          expect.any(Array),
          expect.any(Object),
          expect.objectContaining({excludeSource}),
        );
      },
    );

    test.each([
      ['code', expect.stringContaining('"version":3')],
      [{code: 'code', map: 'custom map'}, 'custom map'],
    ])(
      'returns code and a map when a custom serializer returns %j',
      async (bundle, expectedMap) => {
        server = new Server(
          mergeConfig(config, {
            serializer: {customSerializer: async () => bundle},
          }),
        );

        const result = await server.build({
          ...Server.DEFAULT_BUNDLE_OPTIONS,
          entryFile: 'mybundle.js',
          platform: undefined,
        });

        expect(result).toEqual({code: 'code', map: expectedMap});
      },
    );

    test('Calls the delta bundler with the correct args', async () => {
      await server.build({
        ...Server.DEFAULT_BUNDLE_OPTIONS,
        entryFile: 'foo file',
        platform: undefined,
      });

      expect(getTransformFn).toBeCalledWith(
        [p('/root/foo file')],
        expect.any(Bundler),
        expect.any(DeltaBundler),
        expect.any(Object),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: undefined,
          type: 'module',
          unstable_transformProfile: 'default',
        },
        expect.any(Object),
      );
      expect(getResolveDependencyFn).toBeCalled();

      expect(buildGraph).toBeCalledWith([p('/root/foo file')], {
        lazy: false,
        onProgress: null,
        resolve: expect.any(Function),
        shallow: false,
        transform: expect.any(Function),
        transformOptions: {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: undefined,
          type: 'module',
          unstable_transformProfile: 'default',
        },
        unstable_allowRequireContext: false,
        unstable_enablePackageExports: true,
        unstable_incrementalResolution: false,
      });
    });
  });

  describe.each(['?', '//&'])(
    '/symbolicate endpoint (query delimiter: %s)',
    queryDelimiter => {
      beforeEach(() => {
        fs.mkdirSync(p('/root'));
        fs.writeFileSync(
          p('/root/mybundle.js'),
          'this\nis\njust an example and it is all fake data, yay!',
        );
        fs.writeFileSync(p('/root/foo.js'), 'mock data');
      });

      test('should symbolicate given stack trace', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 2,
                column: 18,
                customPropShouldBeLeftUnchanged: 'foo',
                methodName: 'clientSideMethodName',
              },
            ],
          }),
        });

        const result = response._getJSON();
        expect(result).toEqual({
          codeFrame: {
            content: expect.any(String),
            fileName: p('/root/mybundle.js'),
            location: {
              column: 0,
              row: 1,
            },
          },
          stack: [
            {
              column: 0,
              customPropShouldBeLeftUnchanged: 'foo',
              file: p('/root/mybundle.js'),
              lineNumber: 1,
              methodName: 'clientSideMethodName',
            },
          ],
        });

        // If snapshots in this file have to be updated but fail with
        // "Multiple inline snapshots for the same call are not supported."
        // Change `describe.each(['?', '//&'])` above to run only for one option:
        // like so: `describe.each(['?'])`
        expect(result.codeFrame.content).toMatchInlineSnapshot(`
          "[0m[31m[1m>[22m[39m[90m 1 |[39m [36mthis[39m
           [90m   |[39m [31m[1m^[22m[39m
           [90m 2 |[39m is
           [90m 3 |[39m just an example and it is all fake data[33m,[39m yay[33m![39m[0m"
        `);
      });

      describe('should rewrite URLs before symbolicating', () => {
        test('mapped location symbolicates correctly', async () => {
          const mappedLocation = {
            lineNumber: 2,
            column: 18,
            customPropShouldBeLeftUnchanged: 'foo',
            methodName: 'clientSideMethodName',
          };

          const response = await makeRequest('/symbolicate', {
            headers: {'content-type': 'application/json'},
            data: JSON.stringify({
              stack: [
                {
                  file: `http://localhost:8081/my__REMOVE_THIS_WHEN_REWRITING__bundle.bundle${queryDelimiter}runModule=true`,
                  ...mappedLocation,
                },
              ],
            }),
          });

          expect(response._getJSON()).toEqual(
            JSON.parse(
              (
                await makeRequest('/symbolicate', {
                  headers: {'content-type': 'application/json'},
                  data: JSON.stringify({
                    stack: [
                      {
                        file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                        ...mappedLocation,
                      },
                    ],
                  }),
                })
              )._getString(),
            ),
          );
        });

        test('unmapped location returns the rewritten URL', async () => {
          const unmappedLocation = {
            lineNumber: 200000,
            column: 18,
            customPropShouldBeLeftUnchanged: 'foo',
            methodName: 'clientSideMethodName',
          };

          const response = await makeRequest('/symbolicate', {
            headers: {'content-type': 'application/json'},
            data: JSON.stringify({
              stack: [
                {
                  file: `http://localhost:8081/my__REMOVE_THIS_WHEN_REWRITING__bundle.bundle${queryDelimiter}runModule=true`,
                  ...unmappedLocation,
                },
              ],
            }),
          });

          expect(response._getJSON().stack[0].file).toBe(
            'http://localhost:8081/mybundle.bundle?runModule=true&TEST_URL_WAS_REWRITTEN=true',
          );
        });
      });

      test('should update the graph when symbolicating a second time', async () => {
        const requestData = {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 2,
                column: 18,
                customPropShouldBeLeftUnchanged: 'foo',
                methodName: 'clientSideMethodName',
              },
            ],
          }),
        };

        const IncrementalBundler = require('../../IncrementalBundler').default;
        const updateSpy = jest.spyOn(
          IncrementalBundler.prototype,
          'updateGraph',
        );
        const initSpy = jest.spyOn(
          IncrementalBundler.prototype,
          'initializeGraph',
        );

        // When symbolicating a bundle the first time, we expect to create a graph for it.
        await makeRequest('/symbolicate', requestData);
        expect(initSpy).toBeCalledTimes(1);
        expect(updateSpy).not.toBeCalled();

        // When symbolicating the same bundle a second time, the bundle graph may be out of date.
        // Let's be sure to update the bundle graph.
        await makeRequest('/symbolicate', requestData);
        expect(initSpy).toBeCalledTimes(1);
        expect(updateSpy).toBeCalledTimes(1);
      });

      test('supports the `modulesOnly` option', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true&modulesOnly=true`,
                lineNumber: 2,
                column: 16,
              },
            ],
          }),
        });

        expect(response._getJSON()).toMatchObject({
          stack: [
            expect.objectContaining({
              column: 0,
              file: p('/root/foo.js'),
              lineNumber: 1,
            }),
          ],
        });
      });

      test('supports the `shallow` option', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true&shallow=true`,
                lineNumber: 2,
                column: 18,
                customPropShouldBeLeftUnchanged: 'foo',
                methodName: 'clientSideMethodName',
              },
            ],
          }),
        });

        const result = response._getJSON();
        expect(result).toEqual({
          codeFrame: {
            content: expect.any(String),
            fileName: p('/root/mybundle.js'),
            location: {
              column: 0,
              row: 1,
            },
          },
          stack: [
            {
              column: 0,
              customPropShouldBeLeftUnchanged: 'foo',
              file: p('/root/mybundle.js'),
              lineNumber: 1,
              methodName: 'clientSideMethodName',
            },
          ],
        });
        expect(result.codeFrame.content).toMatchInlineSnapshot(`
          "[0m[31m[1m>[22m[39m[90m 1 |[39m [36mthis[39m
           [90m   |[39m [31m[1m^[22m[39m
           [90m 2 |[39m is
           [90m 3 |[39m just an example and it is all fake data[33m,[39m yay[33m![39m[0m"
        `);
      });

      test('should symbolicate function name if available', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 3,
                column: 18,
              },
            ],
          }),
        });

        expect(response._getJSON()).toMatchObject({
          stack: [
            expect.objectContaining({
              methodName: '<global>',
            }),
          ],
        });
      });

      test('should collapse frames as specified in customizeFrame', async () => {
        // NOTE: See implementation of symbolicator.customizeFrame above.

        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 3,
                column: 18,
              },
            ],
          }),
        });

        expect(response._getJSON()).toMatchObject({
          stack: [
            expect.objectContaining({
              file: p('/root/foo.js'),
              collapse: true,
            }),
          ],
        });
      });

      test('should transform frames as specified in customizeStack', async () => {
        // NOTE: See implementation of symbolicator.customizeStack above.

        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 3,
                column: 18,
              },
            ],
            extraData: {
              customAnnotation: 'Baz',
            },
          }),
        });

        expect(response._getJSON()).toMatchObject({
          stack: [
            expect.objectContaining({
              file: p('/root/foo.js'),
              wasCollapsedBefore: true,
              customAnnotation: 'Baz',
            }),
          ],
        });
      });

      test('should return null codeFrame when symbolicated file is not in the dependency graph', async () => {
        const depGraph = await getDependencyGraph();
        depGraph.doesFileExist.mockReturnValue(false);

        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true`,
                lineNumber: 2,
                column: 18,
                methodName: 'clientSideMethodName',
              },
            ],
          }),
        });

        const result = response._getJSON();
        // Symbolication should still succeed
        expect(result.stack).toEqual([
          expect.objectContaining({
            file: p('/root/mybundle.js'),
            lineNumber: 1,
            column: 0,
            methodName: 'clientSideMethodName',
          }),
        ]);
        // But codeFrame should be null since the file is not in the dep graph
        expect(result.codeFrame).toBeNull();
      });

      test.each([
        ['/[metro-project]/mybundle.js', '/root/mybundle.js'],
        ['/[metro-project]/My%20App.js', '/root/My App.js'],
        ['/%5Bmetro-project%5D/My%20App.js', '/root/My App.js'],
        ['/[metro-project]/My App.js', '/root/My App.js'],
        ['/[metro-project]/100%.js', '/root/100%.js'],
      ])(
        'should return codeFrame when file is the virtual path %s',
        async (file, filePath) => {
          fs.writeFileSync(p(filePath), 'this\nis\nfake source');

          const response = await makeRequest('/symbolicate', {
            headers: {'content-type': 'application/json'},
            data: JSON.stringify({
              stack: [{file, lineNumber: 2, column: 0, methodName: 'test'}],
            }),
          });

          const result = response._getJSON();
          expect(result.stack[0].file).toBe(file);
          expect(result.codeFrame).not.toBeNull();
          expect(result.codeFrame.fileName).toBe(file);
          expect(result.codeFrame.content).toEqual(expect.any(String));
        },
      );

      test('should return codeFrame when file is a relative path (resolved against projectRoot)', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: 'mybundle.js',
                lineNumber: 2,
                column: 0,
                methodName: 'test',
              },
            ],
          }),
        });

        const result = response._getJSON();
        expect(result.stack[0].file).toBe('mybundle.js');
        expect(result.codeFrame).not.toBeNull();
        expect(result.codeFrame.fileName).toBe('mybundle.js');
        expect(result.codeFrame.content).toEqual(expect.any(String));
      });

      // TODO: This probably should restore the *original* file before rewrite
      // or normalisation.
      test('should leave original file and position when cannot symbolicate (after normalisation and rewriting?)', async () => {
        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({
            stack: [
              {
                file: `http://localhost:8081/mybundle.bundle${queryDelimiter}runModule=true&foo__REMOVE_THIS_WHEN_REWRITING__=bar`,
                lineNumber: 200,
                column: 18,
                customPropShouldBeLeftUnchanged: 'foo',
                methodName: 'clientSideMethodName',
              },
            ],
          }),
        });

        expect(response._getJSON()).toMatchInlineSnapshot(`
                  Object {
                    "codeFrame": null,
                    "stack": Array [
                      Object {
                        "column": 18,
                        "customPropShouldBeLeftUnchanged": "foo",
                        "file": "http://localhost:8081/mybundle.bundle?runModule=true&foo=bar&TEST_URL_WAS_REWRITTEN=true",
                        "lineNumber": 200,
                        "methodName": "clientSideMethodName",
                      },
                    ],
                  }
              `);
      });
    },
  );

  describe('/symbolicate handles errors', () => {
    test.each([
      ['clearly-not-json'],
      ...['a string', null, [], 47, {}].map(input => [JSON.stringify(input)]),
    ])('should respond 400 on invalid input: %s', async body => {
      const errorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const response = await makeRequest('/symbolicate', {
        headers: {'content-type': 'application/json'},
        data: body,
      });
      expect(response.statusCode).toEqual(400);
      expect(response._getJSON()).toEqual({
        error:
          body === 'clearly-not-json'
            ? expect.stringContaining('not valid JSON')
            : 'Bad symbolication input, expected object with stack array, got: ' +
              body,
      });
      expect(errorSpy).not.toBeCalled();
    });

    test.each([
      [[], 'frame to be a JSON object'],
      ['', 'frame to be a JSON object'],
      [{file: 2}, 'file to be string or nullish'],
      [{methodName: 2}, 'methodName to be string or nullish'],
      [{lineNumber: 'foo'}, 'lineNumber to be number or nullish'],
      [{column: 'bar'}, 'column to be number or nullish'],
    ])(
      'should respond 400 on an invalid frame input: %s',
      async (frame, expectedReason) => {
        const errorSpy = jest
          .spyOn(console, 'error')
          .mockImplementation(() => {});

        const response = await makeRequest('/symbolicate', {
          headers: {'content-type': 'application/json'},
          data: JSON.stringify({stack: [frame]}),
        });
        expect(response.statusCode).toEqual(400);
        expect(response._getJSON()).toEqual({
          error: 'Bad frame at line 0: Expected ' + expectedReason,
        });
        expect(errorSpy).not.toBeCalled();
      },
    );
  });

  describe('asset URL roots', () => {
    test('anchors asset URLs on projectRoot, not unstable_serverRoot', async () => {
      // $FlowFixMe[unclear-type] - reaching for a private method under test.
      const serverRootServer: any = new Server(
        mergeConfig(config, {
          server: {unstable_serverRoot: p('/')},
        } as InputConfigT),
      );

      await serverRootServer._getAssetsFromDependencies(new Map(), 'ios');

      expect(getAssetsSerializer).toBeCalledWith(
        expect.anything(),
        expect.objectContaining({
          projectRoot: p('/root'),
        }),
      );
    });
  });

  describe('watchFolder prefix resolution', () => {
    let watchFolderServer: $FlowFixMe;

    beforeEach(() => {
      watchFolderServer = new Server(
        mergeConfig(getDefaultValues(p('/')), {
          projectRoot: p('/project'),
          watchFolders: [p('/project'), p('/external/packages')],
          resolver: {blockList: []},
          cacheVersion: '',
          serializer: {
            getRunModuleStatement: moduleId =>
              `require(${JSON.stringify(moduleId)});`,
            polyfillModuleNames: [],
            getModulesRunBeforeMainModule: () => ['InitializeCore'],
          },
          reporter: require('../../lib/reporting').nullReporter,
        } as InputConfigT),
      );
    });

    test.each([
      [p('/project/imgs/a.png')],
      [p('/project/nested/deep/b.png')],
      [p('/external/packages/imgs/c.png')],
      [p('/external/packages/d.png')],
    ])(
      'asset URL path for %s round-trips back to the same file',
      absolutePath => {
        const {getAssetUrlPath} = require('../../Assets');
        const urlPath = getAssetUrlPath(absolutePath, p('/project'), [
          p('/project'),
          p('/external/packages'),
        ]);

        // Mirrors how _processSingleAssetRequest resolves an incoming URL.
        expect(
          path.resolve(
            p('/project'),
            watchFolderServer._rootUrlMap.filePathOfUrlDecodedPathname(
              urlPath,
            ) ?? urlPath,
          ),
        ).toBe(absolutePath);
      },
    );
  });
});
