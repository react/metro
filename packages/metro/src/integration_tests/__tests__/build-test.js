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

import type {SerializerOptions} from '../../DeltaBundler/types';
import type {RunBuildOptions} from '../../index.flow';

const Metro = require('../../..');
const execBundle = require('../execBundle');
const MetroConfig = require('metro-config');
const path = require('node:path');
// $FlowFixMe[untyped-import] source-map has no Flow libdef.
const {SourceMapConsumer} = require('source-map');

jest.setTimeout(30 * 1000);

const INPUT_PATH = path.resolve(__dirname, '../basic_bundle');

test('builds a simple bundle', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });

  const result = await Metro.runBuild(config, {
    entry: 'TestBundle.js',
  });

  expect(execBundle(result.code)).toMatchSnapshot();

  // Assets are not returned by default
  expect(result.assets).toBeUndefined();
});

test.each([
  [false, 1],
  [true, 2],
])(
  'tree shaking preserves production bundle behavior (minify: %s, workers: %s)',
  async (minify, maxWorkers) => {
    const config = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
      maxWorkers,
    });
    const options: RunBuildOptions = {
      entry: 'tree-shaking/index.js',
      dev: false,
      minify,
    };
    const baseline = await Metro.runBuild(config, options);
    const disabled = await Metro.runBuild(
      MetroConfig.mergeConfig(config, {
        transformer: {unstable_treeShake: false},
      }),
      options,
    );
    const enabled = await Metro.runBuild(
      MetroConfig.mergeConfig(config, {
        transformer: {unstable_treeShake: true},
      }),
      options,
    );

    expect(disabled).toEqual(baseline);
    expect(baseline.code).toContain('tree-shake-unused-marker');
    expect(enabled.code).not.toContain('tree-shake-unused-marker');
    expect(baseline.code).toContain('tree-shake-unused-local-function');
    expect(baseline.code).toContain('tree-shake-unused-local-marker');
    expect(baseline.code).toContain('tree-shake-unused-module-marker');
    expect(enabled.code).not.toContain('tree-shake-unused-local-function');
    expect(enabled.code).not.toContain('tree-shake-unused-local-marker');
    expect(enabled.code).not.toContain('tree-shake-unused-module-marker');
    const context: {[key: string]: unknown} = {};
    expect(execBundle(enabled.code, context)).toEqual({
      result: 'tree-shake-kept-marker',
    });
    expect(context.treeShakeSideEffect).toBe(true);
    expect(execBundle(enabled.code)).toEqual(execBundle(baseline.code));

    const generated = enabled.code
      .slice(0, enabled.code.indexOf('tree-shake-kept-marker') - 1)
      .split('\n');
    const line = generated.length;
    const column = generated[line - 1].length;
    const position = new SourceMapConsumer(enabled.map).originalPositionFor({
      line,
      column,
    });
    expect(position.source).toMatch(/\/tree-shaking\/exports\.js$/);
    expect(position.line).toBe(11);
  },
);

test('builds a bundle that runs under a global prefix', async () => {
  const baseConfig = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const config = MetroConfig.mergeConfig(baseConfig, {
    transformer: {globalPrefix: 'app1'},
  });

  const prefixed = await Metro.runBuild(config, {
    entry: 'TestBundle.js',
    dev: true,
  });
  const unprefixed = await Metro.runBuild(baseConfig, {
    entry: 'TestBundle.js',
    dev: true,
  });

  const context: {[key: string]: unknown} = {};
  // Exports cross realms, so compare their serialized form.
  expect(JSON.stringify(execBundle(prefixed.code, context))).toBe(
    JSON.stringify(execBundle(unprefixed.code)),
  );
  expect(
    Object.keys(context)
      .filter(name => /__(r|c|d|registerSegment|accept)$/.test(name))
      .sort(),
  ).toEqual([
    'app1__accept',
    'app1__c',
    'app1__d',
    'app1__r',
    'app1__registerSegment',
  ]);
});

test('tells a custom serializer the reserved string', async () => {
  const baseConfig = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  let reservedString;
  const config = MetroConfig.mergeConfig(baseConfig, {
    serializer: {
      customSerializer: async (
        _entryPoint: string,
        _preModules: unknown,
        _graph: unknown,
        options: SerializerOptions,
      ) => {
        reservedString = options.reservedString;
        return 'code';
      },
    },
  });

  await Metro.runBuild(config, {
    entry: 'TestBundle.js',
    dev: true,
  });

  expect(reservedString).toBe('_$$_METRO_');
});

test.each([
  ['Metro transformer', null, /^\/assets\/\[metro-watchFolders\]\/\d+$/],
  // Doesn't forward the URL path, so uses the project-relative one.
  [
    'custom transformer wrapping Metro transformer',
    'wrapper-transformer.js',
    /^\/assets\/\.\.$/,
  ],
])(
  'agrees with getAssets on the URL of an asset outside projectRoot (%s)',
  async (_name, transformer, expectedLocation) => {
    const projectRoot = path.join(INPUT_PATH, 'external-asset');
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const config = MetroConfig.mergeConfig(baseConfig, {
      projectRoot,
      ...(transformer != null
        ? {transformerPath: path.join(projectRoot, transformer)}
        : null),
    });

    const result = await Metro.runBuild(config, {
      entry: 'index.js',
      assets: true,
    });

    // $FlowFixMe[incompatible-use] - the bundle evaluates to the asset data
    const {httpServerLocation} = execBundle(result.code);
    expect(httpServerLocation).toMatch(expectedLocation);
    expect(result.assets?.map(asset => asset.httpServerLocation)).toEqual([
      httpServerLocation,
    ]);
  },
);

test('build a simple bundle with polyfills', async () => {
  const baseConfig = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const config = MetroConfig.mergeConfig(baseConfig, {
    serializer: {
      polyfillModuleNames: [path.join(INPUT_PATH, 'polyfill.js')],
    },
  });

  const result = await Metro.runBuild(config, {
    entry: 'TestPolyfill.js',
  });
  expect(execBundle(result.code)).toBe('POLYFILL_IS_INJECTED');
});

test('builds a bundle with BigInt and exponentiation syntax', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });

  const result = await Metro.runBuild(config, {
    entry: 'TestBigInt.js',
  });

  const BI = BigInt;
  expect(execBundle(result.code)).toBe(BI(8));
});

test('build a simple bundle with assets', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const result = await Metro.runBuild(config, {
    assets: true,
    entry: 'TestBundle.js',
  });
  expect(result.assets).toEqual([
    {
      __packager_asset: true,
      fileSystemLocation: expect.stringMatching(/basic_bundle$/),
      files: [expect.stringMatching(/test.png$/)],
      hash: '77d45c1f7fa73c0f6c444a830dc42f67',
      height: 8,
      httpServerLocation: '/assets',
      name: 'test',
      scales: [1],
      type: 'png',
      width: 8,
    },
  ]);
});

test('allows specifying paths to save bundle and maps', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const mockSave = jest.fn();

  await Metro.runBuild(config, {
    entry: 'TestBundle.js',
    output: {
      ...require('../../shared/output/bundle'),
      save: mockSave,
    },
    sourceMapOut: 'TestBundle.custommap',
    sourceMap: true,
    bundleOut: 'TestBundle.jsbundle',
  });

  expect(mockSave).toBeCalledWith(
    {
      code: expect.any(String),
      map: expect.any(String),
    },
    expect.objectContaining({
      bundleOutput: 'TestBundle.jsbundle',
      sourcemapOutput: 'TestBundle.custommap',
    }),
    expect.any(Function),
  );
});

test('builds a bundle from a file in a directory literally named [metro-project]', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });

  const result = await Metro.runBuild(config, {
    entry: './[metro-project]/LiteralDir.js',
  });

  expect(execBundle(result.code)).toBe('from-literal-dir');
});

// $FlowFixMe[prop-missing] - test.failing is not in Flow's Jest types
test.failing(
  'runBuild resolves entry against projectRoot, not unstable_serverRoot',
  async () => {
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const config = MetroConfig.mergeConfig(baseConfig, {
      server: {unstable_serverRoot: path.resolve(INPUT_PATH, '..')},
    });

    const result = await Metro.runBuild(config, {
      entry: 'TestBundle.js',
    });

    expect(execBundle(result.code)).toBeDefined();
  },
);

test('(unstable) allows specifying a transform profile', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const hermesResult = await Metro.runBuild(config, {
    entry: 'TestBundle.js',
    minify: true,
    unstable_transformProfile: 'hermes-stable',
  });
  const defaultResult = await Metro.runBuild(config, {
    entry: 'TestBundle.js',
    minify: true,
    unstable_transformProfile: 'default',
  });

  // Assumption: We won't minify JS for Hermes targets. Use this to infer that
  // transform profile passes through to the transformer.
  expect(hermesResult.code.length).toBeGreaterThan(defaultResult.code.length);
});
