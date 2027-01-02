/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

'use strict';

jest
  .setMock('jest-worker', () => ({}))
  .mock('node:fs', () => new (require('metro-memory-fs'))())
  .mock('node:assert')
  .mock('../getTransformCacheKey', () => jest.fn(() => 'hash'))
  .mock('../WorkerFarm')
  .mock('/path/to/transformer.js', () => ({}), {virtual: true});

import type {TransformResult} from '../types';
import type {TransformerConfig, TransformOptions} from '../Worker';
import type {CacheStore} from 'metro-cache';
import type {ConfigT} from 'metro-config';
import type {
  FinalizedOutput,
  FinalizeOptions,
  ModuleSyntaxMeta,
} from 'metro-transform-worker';

// Must be required after mocks above
const Transformer = require('../Transformer').default;
const {getDefaultValues} = require('metro-config').getDefaultConfig;
const {mergeConfig} = require('metro-config/private/loadConfig');
const path = require('node:path');

const fs = jest.requireMock('node:fs');

type GetTransformCacheKeyMock = JestMockFn<
  [
    {
      readonly cacheVersion: string,
      readonly projectRoot: string,
      readonly transformerConfig: TransformerConfig,
    },
  ],
  string,
>;
const getTransformCacheKey: GetTransformCacheKeyMock = jest.requireMock(
  '../getTransformCacheKey',
);
const MockWorkerFarm: JestMockFn<[ConfigT, TransformerConfig], void> =
  jest.requireMock('../WorkerFarm').default;
const finalizeModule: JestMockFn<
  [string, ModuleSyntaxMeta, FinalizeOptions],
  Promise<FinalizedOutput>,
> = jest.requireMock('../WorkerFarm').default.prototype.finalizeModule;

// Transform options with only the fields that a test sets, which the mocked
// worker receives as they are.
function partialOptions(
  options: Partial<TransformOptions> = {},
): TransformOptions {
  // $FlowFixMe[incompatible-type] - deliberately partial transform options
  return options;
}

// Stands in for a transform result, which these tests identify by `output`.
function fakeResult(output: string): TransformResult<> {
  // $FlowFixMe[incompatible-type] - a deliberately partial transform result
  return {output};
}

describe('Transformer', function () {
  let watchFolders: Array<string>;
  let projectRoot: string;
  let commonOptions: ConfigT;
  const getOrComputeSha1 = jest.fn(async () => ({
    sha1: '0123456789012345678901234567890123456789',
  }));

  beforeEach(function () {
    const baseConfig = {
      resolver: {
        extraNodeModules: {},
        resolverMainFields: [],
      },
      transformer: {
        assetRegistryPath: '/AssetRegistry.js',
        enableBabelRCLookup: true,
      },
      cacheStores: [],
      cacheVersion: 'smth',
      projectRoot: '/root',
      resetCache: false,
      transformerPath: '/path/to/transformer.js',
      watchFolders: ['/root'],
    };

    commonOptions = mergeConfig(getDefaultValues('/'), baseConfig);

    projectRoot = '/root';
    watchFolders = [projectRoot];

    fs.mkdirSync('/path/to', {recursive: true});
    fs.mkdirSync('/root', {recursive: true});
    fs.writeFileSync('/path/to/transformer.js', '');

    getTransformCacheKey.mockClear();
    finalizeModule.mockClear();
  });

  test('uses new cache layers when transforming if requested to do so', async () => {
    const get = jest.fn();
    const set = jest.fn();

    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [{get, set, clear: jest.fn()}],
        watchFolders,
      },
      {getOrComputeSha1},
    );

    jest
      .mocked(require('../WorkerFarm').default.prototype.transform)
      .mockReturnValue({
        sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        result: {},
      });

    await transformerInstance.transformFile('./foo.js', partialOptions());

    // We got the SHA-1 of the file from the dependency graph.
    expect(getOrComputeSha1).toBeCalledWith('./foo.js');

    // Only one get, with the original SHA-1.
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0].toString('hex')).toMatch(
      '0123456789012345678901234567890123456789',
    );

    // Only one set, with the *modified* SHA-1. This happens when the file gets
    // modified between querying the caches and saving.
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0].toString('hex')).toMatch(
      'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
    );

    // But, the common part of the key remains the same.
    expect(get.mock.calls[0][0].toString('hex').substr(0, 32)).toBe(
      set.mock.calls[0][0].toString('hex').substr(0, 32),
    );
  });

  test.each([
    [true, true],
    [false, undefined],
  ])(
    'with resolver.unstable_allowVirtualModules: %s, sets unstable_supportsInlineModules in the keyed worker config to %s',
    (unstable_allowVirtualModules, expected) => {
      // eslint-disable-next-line no-new
      new Transformer(
        {
          ...commonOptions,
          cacheStores: [{get: jest.fn(), set: jest.fn(), clear: jest.fn()}],
          resolver: {...commonOptions.resolver, unstable_allowVirtualModules},
          // The resolver option is the only source of this value.
          transformer: {
            ...commonOptions.transformer,
            unstable_supportsInlineModules: !unstable_allowVirtualModules,
          },
          watchFolders,
        },
        {getOrComputeSha1},
      );

      const {transformerConfig} =
        getTransformCacheKey.mock.calls[0][0].transformerConfig;
      expect(transformerConfig.unstable_supportsInlineModules).toBe(expected);
      expect(
        Object.hasOwn(transformerConfig, 'unstable_supportsInlineModules'),
      ).toBe(expected === true);

      expect(MockWorkerFarm.mock.lastCall[1].transformerConfig).toBe(
        transformerConfig,
      );
    },
  );

  test('keeps transformer.unstable_shareTransformResults out of the keyed worker config', () => {
    // eslint-disable-next-line no-new
    new Transformer(
      {
        ...commonOptions,
        cacheStores: [{get: jest.fn(), set: jest.fn(), clear: jest.fn()}],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );

    const {transformerConfig} =
      getTransformCacheKey.mock.calls[0][0].transformerConfig;
    expect(
      Object.hasOwn(transformerConfig, 'unstable_shareTransformResults'),
    ).toBe(false);
  });

  test.each([
    [true, 1, true],
    [false, 2, false],
  ])(
    'with transformer.unstable_shareTransformResults: %s, two transforms of one file read the cache %s time(s), sharing output: %s',
    async (unstable_shareTransformResults, expectedReads, expectShared) => {
      const result = {
        dependencies: [],
        output: [{type: 'js/module', data: {code: '__d(function() {});'}}],
      };
      // Return a new copy on each read, as a deserializing store does.
      const get = jest.fn(() => structuredClone(result));
      const transformerInstance = new Transformer(
        {
          ...commonOptions,
          cacheStores: [{get, set: jest.fn(), clear: jest.fn()}],
          transformer: {
            ...commonOptions.transformer,
            unstable_shareTransformResults,
          },
          watchFolders,
        },
        {getOrComputeSha1},
      );

      const first = await transformerInstance.transformFile(
        './foo.js',
        partialOptions(),
      );
      const second = await transformerInstance.transformFile(
        './foo.js',
        partialOptions(),
      );

      expect(get).toHaveBeenCalledTimes(expectedReads);
      expect(second.output === first.output).toBe(expectShared);
      expect(second.output).toEqual(first.output);
      expect(second.unstable_transformResultKey).toBe(
        first.unstable_transformResultKey,
      );
    },
  );

  test('with transformer.unstable_shareTransformResults, does not share between transform options', async () => {
    const get = jest.fn(() => ({
      dependencies: [],
      output: [{type: 'js/module', data: {code: ''}}],
    }));
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [{get, set: jest.fn(), clear: jest.fn()}],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );

    const dev = await transformerInstance.transformFile(
      './foo.js',
      partialOptions({
        dev: true,
      }),
    );
    const prod = await transformerInstance.transformFile(
      './foo.js',
      partialOptions({
        dev: false,
      }),
    );

    expect(get).toHaveBeenCalledTimes(2);
    expect(prod.output).not.toBe(dev.output);
    expect(prod.unstable_transformResultKey).not.toBe(
      dev.unstable_transformResultKey,
    );
  });

  test('with transformer.unstable_shareTransformResults, releaseSharedResults drops released results whose output is not held', async () => {
    const get = jest.fn(() => ({
      dependencies: [],
      output: [{type: 'js/module', data: {code: ''}}],
    }));
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [{get, set: jest.fn(), clear: jest.fn()}],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );

    const first = await transformerInstance.transformFile(
      './foo.js',
      partialOptions(),
    );
    transformerInstance.releaseSharedResults({
      paths: ['./foo.js'],
      heldOutputs: new Set([first.output]),
    });
    await transformerInstance.transformFile('./foo.js', partialOptions());
    expect(get).toHaveBeenCalledTimes(1);

    transformerInstance.releaseSharedResults({
      paths: ['./foo.js'],
      heldOutputs: new Set(),
    });
    const third = await transformerInstance.transformFile(
      './foo.js',
      partialOptions(),
    );
    expect(get).toHaveBeenCalledTimes(2);
    expect(third.output).not.toBe(first.output);
  });

  test('with transformer.unstable_shareTransformResults and empty cacheStores, transforms once and shares the result', async () => {
    const transform = require('../WorkerFarm').default.prototype.transform;
    jest.mocked(transform).mockClear();
    jest.mocked(transform).mockImplementation(async () => ({
      sha1: '0123456789012345678901234567890123456789',
      result: {dependencies: [], output: [{type: 'js/module', data: {}}]},
    }));
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );

    const first = await transformerInstance.transformFile(
      './foo.js',
      partialOptions(),
    );
    const second = await transformerInstance.transformFile(
      './foo.js',
      partialOptions(),
    );

    expect(transform).toHaveBeenCalledTimes(1);
    expect(second.output).toBe(first.output);
    jest.mocked(transform).mockReset();
  });

  test('with transformer.unstable_shareTransformResults, keys a result by the SHA-1 the worker transformed', async () => {
    const set = jest.fn();
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [{get: jest.fn(), set, clear: jest.fn()}],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );
    // The file changed between hashing and transforming it.
    jest
      .mocked(require('../WorkerFarm').default.prototype.transform)
      .mockReturnValue({
        sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        result: {dependencies: [], output: [{type: 'js/module', data: {}}]},
      });

    const result = await transformerInstance.transformFile(
      './foo.js',
      partialOptions(),
    );

    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0][0].toString('hex')).toMatch(
      'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
    );
    expect(result.unstable_transformResultKey).toBe(
      set.mock.calls[0][0].toString(),
    );
  });

  test('with transformer.unstable_shareTransformResults, reports one cache read error for concurrent requests', async () => {
    const readError = new Error('Cache read error');
    const get = jest.fn(async () => {
      throw readError;
    });
    const mockReporter = {update: jest.fn()};
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        reporter: mockReporter,
        cacheStores: [{get, set: jest.fn(), clear: jest.fn()}],
        transformer: {
          ...commonOptions.transformer,
          unstable_shareTransformResults: true,
        },
        watchFolders,
      },
      {getOrComputeSha1},
    );

    const results = await Promise.allSettled([
      transformerInstance.transformFile('./foo.js', partialOptions()),
      transformerInstance.transformFile('./foo.js', partialOptions()),
    ]);

    expect(results).toEqual([
      {status: 'rejected', reason: readError},
      {status: 'rejected', reason: readError},
    ]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(mockReporter.update).toHaveBeenCalledTimes(1);
    expect(mockReporter.update).toBeCalledWith({
      type: 'cache_read_error',
      error: readError,
    });
  });

  test('logs cache read errors to reporter', async () => {
    const readError = new Error('Cache write error');
    const get = jest.fn().mockImplementation(() => {
      throw readError;
    });
    const set = jest.fn();
    const mockReporter = {
      update: jest.fn(),
    };

    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        reporter: mockReporter,
        cacheStores: [{get, set, clear: jest.fn()}],
        watchFolders,
      },
      {getOrComputeSha1},
    );

    jest
      .mocked(require('../WorkerFarm').default.prototype.transform)
      .mockReturnValue({
        sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        result: {},
      });

    await expect(
      transformerInstance.transformFile('./foo.js', partialOptions()),
    ).rejects.toBe(readError);

    expect(get).toHaveBeenCalledTimes(1);

    expect(mockReporter.update).toBeCalledWith({
      type: 'cache_read_error',
      error: readError,
    });
  });

  test('logs cache write errors to reporter', async () => {
    class MockStore {
      get: JestMockFn<[Buffer], ?TransformResult<>> = jest.fn();
      set: JestMockFn<[Buffer, TransformResult<>], void> = jest
        .fn<[Buffer, TransformResult<>], void>()
        .mockImplementation(() => {
          throw writeError;
        });
      clear: JestMockFn<[], void> = jest.fn();
    }
    const store = new MockStore();
    const writeError = new Error('Cache write error');
    const mockReporter = {
      update: jest.fn(),
    };

    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        reporter: mockReporter,
        cacheStores: [store],
        watchFolders,
      },
      {getOrComputeSha1},
    );

    jest
      .mocked(require('../WorkerFarm').default.prototype.transform)
      .mockReturnValue({
        sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        result: {},
      });

    let resolve;
    const waitForError = new Promise(r => {
      resolve = r;
    });
    mockReporter.update.mockImplementation(event => {
      if (event.type === 'cache_write_error') {
        resolve();
      }
    });

    await Promise.all([
      transformerInstance.transformFile('./foo.js', partialOptions()),
      waitForError,
    ]);

    expect(store.set).toHaveBeenCalledTimes(1);

    expect(mockReporter.update).toBeCalledWith({
      type: 'cache_write_error',
      error: new AggregateError(
        [writeError],
        'Cache write failed for store(s): MockStore',
      ),
    });
  });

  test('short-circuits the transformer cache key when the cache is disabled', async () => {
    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [],
        watchFolders,
      },
      {getOrComputeSha1},
    );

    jest
      .mocked(require('../WorkerFarm').default.prototype.transform)
      .mockReturnValue({
        sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
        result: {},
      });

    await transformerInstance.transformFile('./foo.js', partialOptions());

    expect(getTransformCacheKey).not.toBeCalled();
  });

  function createFinalizationTransformer() {
    const store = new Map<string, TransformResult<>>();
    const cacheStore: CacheStore<TransformResult<>> = {
      get: key => store.get(key.toString('hex')),
      set: (key, value) => {
        store.set(key.toString('hex'), value);
      },
      clear: () => store.clear(),
    };
    return new Transformer(
      {
        ...commonOptions,
        cacheStores: [cacheStore],
        watchFolders,
      },
      {getOrComputeSha1},
    );
  }

  test('reuses finalization cache for identical finalize inputs', async () => {
    const transformerInstance = createFinalizationTransformer();
    const finalized: FinalizedOutput = {
      code: 'c',
      lineCount: 1,
      map: {mappings: '', names: []},
    };
    finalizeModule.mockImplementation(async () => finalized);

    const moduleSyntax: ModuleSyntaxMeta = {
      directExportNames: [],
      exports: [],
      isESModule: true,
      parserPlugins: [],
    };
    const options: FinalizeOptions = {
      usedExports: {type: 'named', names: ['foo']},
      filename: '/root/file.js',
      reexportDemandBySource: {'./dep': ['foo']},
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow', 'jsx'],
    };

    const first = await transformerInstance.finalizeModule(
      'transform-key-1',
      'export * from "./dep";',
      moduleSyntax,
      options,
    );
    const second = await transformerInstance.finalizeModule(
      'transform-key-1',
      'export * from "./dep";',
      moduleSyntax,
      options,
    );

    expect(first).toBe(finalized);
    expect(second).toBe(finalized);
    expect(finalizeModule).toHaveBeenCalledTimes(1);
  });

  test('finalization cache key includes reexport demand, dependency slots and live bindings', async () => {
    const transformerInstance = createFinalizationTransformer();
    finalizeModule.mockImplementation(async () => ({
      code: 'a',
      lineCount: 1,
      map: {mappings: '', names: []},
    }));

    const moduleSyntax: ModuleSyntaxMeta = {
      directExportNames: [],
      exports: [],
      isESModule: true,
      parserPlugins: [],
    };

    const baseOptions: Omit<FinalizeOptions, 'reexportDemandBySource'> = {
      usedExports: {type: 'named', names: ['foo']},
      filename: '/root/file.js',
      dependencyMapName: '_dependencyMap',
      globalPrefix: '',
      minify: false,
      minifierPath: 'minifyModulePath',
      minifierConfig: {output: {comments: false}},
      dev: false,
      eliminatedReexportSources: {},
      parserPlugins: ['flow', 'jsx'],
    };

    await transformerInstance.finalizeModule(
      'transform-key-2',
      'export * from "./dep";',
      moduleSyntax,
      {...baseOptions, reexportDemandBySource: {'./dep': ['foo']}},
    );
    await transformerInstance.finalizeModule(
      'transform-key-2',
      'export * from "./dep";',
      moduleSyntax,
      {...baseOptions, reexportDemandBySource: {'./dep': ['bar']}},
    );
    await transformerInstance.finalizeModule(
      'transform-key-2',
      'export * from "./dep";',
      moduleSyntax,
      {
        ...baseOptions,
        reexportDemandBySource: {'./dep': ['bar']},
        esmDependencyIndices: {'./dep': 2},
      },
    );

    await transformerInstance.finalizeModule(
      'transform-key-2',
      'export * from "./dep";',
      moduleSyntax,
      {
        ...baseOptions,
        reexportDemandBySource: {'./dep': ['bar']},
        esmDependencyIndices: {'./dep': 2},
        liveBindings: true,
      },
    );

    expect(finalizeModule).toHaveBeenCalledTimes(4);
  });

  test('passes an indexed watch folder URL path to asset transforms', async () => {
    const workerTransform =
      require('../WorkerFarm').default.prototype.transform;
    jest.mocked(workerTransform).mockClear();
    jest.mocked(workerTransform).mockReturnValue({
      sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
      result: {},
    });
    fs.mkdirSync('/external', {recursive: true});

    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [],
        watchFolders: ['/root', '/external'],
      },
      {getOrComputeSha1},
    );

    await transformerInstance.transformFile(
      '/external/imgs/a.png',
      partialOptions({
        type: 'asset',
      }),
    );

    expect(workerTransform).toHaveBeenCalledWith(
      path.join('..', 'external', 'imgs', 'a.png'),
      {type: 'asset'},
      undefined,
      '[metro-watchFolders]/1/imgs/a.png',
    );
  });

  test('passes a dynamic root URL path to asset transforms, reading roots on each transform', async () => {
    const workerTransform =
      require('../WorkerFarm').default.prototype.transform;
    jest.mocked(workerTransform).mockClear();
    jest.mocked(workerTransform).mockReturnValue({
      sha1: 'abcdefabcdefabcdefabcdefabcdefabcdefabcd',
      result: {},
    });
    let dynamicRoots: ReadonlyArray<{id: string, rootDir: string}> = [];
    const getDynamicRoots = jest.fn(() => dynamicRoots);

    const transformerInstance = new Transformer(
      {
        ...commonOptions,
        cacheStores: [],
        watchFolders: ['/root'],
      },
      {getDynamicRoots, getOrComputeSha1},
    );
    dynamicRoots = [{id: '01234567', rootDir: '/other'}];

    await transformerInstance.transformFile(
      '/other/imgs/a.png',
      partialOptions({
        type: 'asset',
      }),
    );

    expect(getDynamicRoots).toHaveBeenCalled();
    expect(workerTransform).toHaveBeenCalledWith(
      path.join('..', 'other', 'imgs', 'a.png'),
      {type: 'asset'},
      undefined,
      '[metro-watchFolders]/01234567/imgs/a.png',
    );
  });

  test('does not start workers if the transformer cache key throws', () => {
    const error = new Error("Cannot find module 'babel-preset-expo'");
    getTransformCacheKey.mockImplementationOnce(() => {
      throw error;
    });
    MockWorkerFarm.mockClear();

    expect(
      () =>
        new Transformer(
          {
            ...commonOptions,
            cacheStores: [{get: jest.fn(), set: jest.fn(), clear: jest.fn()}],
            watchFolders,
          },
          {getOrComputeSha1},
        ),
    ).toThrow(error);
    expect(MockWorkerFarm).not.toBeCalled();
  });

  describe('with unstable_hedgeCacheReadsAfterMs', () => {
    const SLOW_SHA1 = 'ffffffffffffffffffffffffffffffffffffffff';
    const local = {
      sha1: '0123456789012345678901234567890123456789',
      result: {output: 'local'},
    };
    let transform;

    beforeEach(() => {
      jest.useFakeTimers();
      transform = require('../WorkerFarm').default.prototype.transform;
      jest.mocked(transform).mockReset();
      jest.mocked(transform).mockResolvedValue(local);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    function createTransformer(get: CacheStore<TransformResult<>>['get']) {
      return new Transformer(
        {
          ...commonOptions,
          cacheStores: [{get, set: jest.fn(), clear: jest.fn()}],
          unstable_hedgeCacheReadsAfterMs: 100,
          watchFolders,
        },
        {getOrComputeSha1},
      );
    }

    function after<T>(ms: number, value: T): Promise<T> {
      return new Promise(resolve => setTimeout(() => resolve(value), ms));
    }

    test('uses a cache hit that arrives within the delay', async () => {
      const transformer = createTransformer(() =>
        after(50, fakeResult('cache')),
      );
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(50);

      expect(await promise).toMatchObject(fakeResult('cache'));
      expect(transform).not.toHaveBeenCalled();
    });

    test('transforms immediately on a cache miss within the delay', async () => {
      const transformer = createTransformer(() => after(50, null));
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(50);

      expect(await promise).toMatchObject({output: 'local'});
      expect(transform).toHaveBeenCalledTimes(1);
    });

    test('uses the local transform when the cache is slower', async () => {
      const transformer = createTransformer(() =>
        after(1000, fakeResult('cache')),
      );
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(100);

      expect(await promise).toMatchObject({output: 'local'});
      expect(transform).toHaveBeenCalledTimes(1);
    });

    test('uses a slow cache hit that beats the local transform', async () => {
      jest.mocked(transform).mockImplementation(() => after(1000, local));
      const transformer = createTransformer(() =>
        after(200, fakeResult('cache')),
      );
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(200);

      expect(await promise).toMatchObject(fakeResult('cache'));
    });

    test('does not start queued speculative transforms once the cache answers', async () => {
      // Two slots (maxWorkers * 2) are busy with required transforms.
      jest.mocked(transform).mockImplementation(() => after(1000, local));
      const transformer = new Transformer(
        {
          ...commonOptions,
          maxWorkers: 1,
          cacheStores: [
            {
              get: key =>
                key.toString('hex').endsWith(SLOW_SHA1)
                  ? after(300, fakeResult('cache'))
                  : Promise.resolve(null),
              set: jest.fn(),
              clear: jest.fn(),
            },
          ],
          unstable_hedgeCacheReadsAfterMs: 100,
          watchFolders,
        },
        {getOrComputeSha1},
      );
      const busy = [
        transformer.transformFile('./a.js', partialOptions()),
        transformer.transformFile('./b.js', partialOptions()),
      ];
      getOrComputeSha1.mockImplementationOnce(async () => ({sha1: SLOW_SHA1}));
      const slow = transformer.transformFile('./slow.js', partialOptions());
      await jest.advanceTimersByTimeAsync(300);

      expect(await slow).toMatchObject(fakeResult('cache'));
      await jest.advanceTimersByTimeAsync(1000);
      await Promise.all(busy);
      expect(transform).toHaveBeenCalledTimes(2);
    });

    test('uses a slow cache hit when the local transform fails first', async () => {
      jest.mocked(transform).mockImplementation(() =>
        after(50, null).then(() => {
          throw new Error('worker crashed');
        }),
      );
      const transformer = createTransformer(() =>
        after(300, fakeResult('cache')),
      );
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(300);

      expect(await promise).toMatchObject(fakeResult('cache'));
    });

    test('fails with the local error when the cache then misses', async () => {
      jest.mocked(transform).mockImplementation(() =>
        after(50, null).then(() => {
          throw new Error('worker crashed');
        }),
      );
      const transformer = createTransformer(() => after(300, null));
      const promise = transformer
        .transformFile('./foo.js', partialOptions())
        .catch(e => e);
      await jest.advanceTimersByTimeAsync(300);

      expect(await promise).toEqual(new Error('worker crashed'));
    });

    test('does not write a local winner to the remote store that then hits', async () => {
      const remoteSet = jest.fn();
      const transformer = new Transformer(
        {
          ...commonOptions,
          cacheStores: [
            {get: () => null, set: jest.fn(), clear: jest.fn()},
            {
              get: () => after(1000, fakeResult('cache')),
              set: remoteSet,
              clear: jest.fn(),
            },
          ],
          unstable_hedgeCacheReadsAfterMs: 100,
          watchFolders,
        },
        {getOrComputeSha1},
      );
      const promise = transformer.transformFile('./foo.js', partialOptions());
      await jest.advanceTimersByTimeAsync(100);

      expect(await promise).toMatchObject({output: 'local'});
      await jest.advanceTimersByTimeAsync(1000);
      expect(remoteSet).not.toHaveBeenCalled();
    });

    test('does not start a queued speculative transform after the cache read fails', async () => {
      // Two slots (maxWorkers * 2) are busy with required transforms.
      jest.mocked(transform).mockImplementation(() => after(1000, local));
      const transformer = new Transformer(
        {
          ...commonOptions,
          maxWorkers: 1,
          cacheStores: [
            {
              get: key =>
                key.toString('hex').endsWith(SLOW_SHA1)
                  ? after(300, null).then(() => {
                      throw new Error('cache unavailable');
                    })
                  : Promise.resolve(null),
              set: jest.fn(),
              clear: jest.fn(),
            },
          ],
          unstable_hedgeCacheReadsAfterMs: 100,
          watchFolders,
        },
        {getOrComputeSha1},
      );
      const busy = [
        transformer.transformFile('./a.js', partialOptions()),
        transformer.transformFile('./b.js', partialOptions()),
      ];
      getOrComputeSha1.mockImplementationOnce(async () => ({sha1: SLOW_SHA1}));
      const slow = transformer
        .transformFile('./slow.js', partialOptions())
        .catch(e => e);
      await jest.advanceTimersByTimeAsync(300);

      expect(await slow).toEqual(new Error('cache unavailable'));
      await jest.advanceTimersByTimeAsync(1000);
      await Promise.all(busy);
      expect(transform).toHaveBeenCalledTimes(2);
    });
  });
});
