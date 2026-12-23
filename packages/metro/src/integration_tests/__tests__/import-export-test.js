/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

const Metro = require('../../..');
const execBundle = require('../execBundle');
const MetroConfig = require('metro-config');

jest.setTimeout(30 * 1000);

test('builds a simple bundle', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });

  const result = await Metro.runBuild(config, {
    entry: 'import-export/index.js',
  });

  const object = execBundle(result.code);
  const cjs = await object.asyncImportCJS;

  expect(object.extraData.renamedObject).toBe(
    'export-destructuring: RENAMED_OBJECT',
  );
  expect(object.extraData.objectRest).toEqual({
    remaining: 'export-destructuring: OBJECT_REST',
  });
  expect(object.extraData.arrayFirst).toBe('export-destructuring: ARRAY_FIRST');
  expect(object.extraData.arrayRest).toEqual([
    'export-destructuring: ARRAY_REST',
  ]);
  expect(object.extraData.namespaceReExportDefault).toBe('export-2: DEFAULT');
  expect(object.extraData.namespaceReExportFoo).toBe('export-2: FOO');
  expect(object.extraData.exportStarDefault).toBe(
    'export-star-overrides: DEFAULT',
  );
  expect(object.extraData.exportStarEvaluationOrder).toEqual([
    'source module',
    'barrel body',
  ]);
  expect(object.extraData.exportStarOverridden).toBe(
    'export-star-overrides: OVERRIDDEN',
  );
  expect(object.extraData.exportStarSourceOnly).toBe(
    'export-star-source: SOURCE_ONLY',
  );
  expect(object).toMatchSnapshot();
  expect(cjs).toEqual(expect.objectContaining(cjs.default));

  await expect(object.asyncImportCJS).resolves.toMatchSnapshot();
  await expect(object.asyncImportESM).resolves.toMatchSnapshot();
});

test.each([
  ['development', true],
  ['production', false],
])(
  'runs async imports in a %s bundle with an inlined dependency map',
  async (_name, dev) => {
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const config = MetroConfig.mergeConfig(baseConfig, {
      serializer: {unstable_inlineDependencyMap: true},
      transformer: {unstable_dependencyMapReservedName: '_$$_DEPMAP'},
    });

    const result = await Metro.runBuild(config, {
      entry: 'import-export/index.js',
      dev,
      minify: !dev,
    });

    expect(result.code).not.toMatch(/_\$\$_DEPMAP\s*\[/);
    const object = execBundle(result.code);
    await expect(object.asyncImportCJS).resolves.toMatchObject({
      foo: 'export-5: FOO',
    });
    await expect(object.asyncImportESM).resolves.toMatchObject({
      default: 'export-6: DEFAULT',
      foo: 'export-6: FOO',
    });
    expect(object.asyncImportMaybeSyncCJS).toMatchObject({
      foo: 'export-7: FOO',
    });
    expect(object.asyncImportMaybeSyncESM).toMatchObject({
      default: 'export-8: DEFAULT',
      foo: 'export-8: FOO',
    });
  },
);

async function build(
  entry,
  {dev = false, inlineRequires, liveBindings, polyfills = []},
) {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const {getTransformOptions} = config.transformer;
  return await Metro.runBuild(
    {
      ...config,
      serializer: {
        ...config.serializer,
        getPolyfills: options => [
          ...config.serializer.getPolyfills(options),
          ...polyfills,
        ],
      },
      transformer: {
        ...config.transformer,
        getTransformOptions: async (...args) => {
          const options = await getTransformOptions(...args);
          return {
            ...options,
            transform: {
              ...options.transform,
              ...(inlineRequires != null ? {inlineRequires} : null),
            },
          };
        },
      },
    },
    {
      customTransformOptions: {unstable_liveBindings: liveBindings},
      dev,
      entry,
    },
  );
}

test.each([[false], [true]])(
  'builds the same bundle with unstable_liveBindings (dev: %s)',
  async dev => {
    const snapshot = await build('import-export/index.js', {
      dev,
      liveBindings: false,
    });
    const live = await build('import-export/index.js', {
      dev,
      liveBindings: true,
    });
    expect(live.code).not.toBe(snapshot.code);

    // The bundles' functions are distinct, so compare them by name.
    const named = value =>
      JSON.parse(
        JSON.stringify(value, (key, item) =>
          typeof item === 'function' ? `[Function ${item.name}]` : item,
        ),
      );
    expect(named(execBundle(live.code))).toEqual(
      named(execBundle(snapshot.code)),
    );
  },
);

test.each([[false], [true]])(
  'reads imports and re-exports in a cycle at each use with unstable_liveBindings (dev: %s)',
  async dev => {
    const result = await build('import-export-cycle/index.js', {
      dev,
      liveBindings: true,
    });

    expect(execBundle(result.code).default).toEqual(['a', 'D', 'a', 'D', 'a']);
  },
);

test.each([[false], [true]])(
  'builds the module system and polyfills with the unstable_liveBindings of the bundle (%s)',
  async liveBindings => {
    const result = await build('import-export/index.js', {
      liveBindings,
      polyfills: [
        require.resolve('../basic_bundle/liveBindingsPolyfillForTest'),
      ],
    });

    const context = {};
    execBundle(result.code, context);
    expect(context.polyfillLiveBindings).toBe(liveBindings);
  },
);

test.each([
  // With inline requires, a module is evaluated when a name that is
  // re-exported from it is first read. `export *` is never deferred.
  [true, ['star'], ['A', 'star', 'a']],
  // Without, when the module that re-exports from it is.
  [false, ['b', 'a', 'star'], ['A', 'b', 'a', 'star']],
])(
  'evaluates re-exported modules lazily with unstable_liveBindings only under inline requires (inlineRequires: %s)',
  async (inlineRequires, afterBarrel, afterA) => {
    const result = await build('import-export-lazy/index.js', {
      inlineRequires,
      liveBindings: true,
    });

    expect(execBundle(result.code).default).toEqual({
      keys: ['a', 'defaultOfA', 'b', 'star'],
      afterBarrel,
      afterA,
      values: ['default of a', 'B', 'STAR'],
      afterAll: inlineRequires ? ['star', 'a', 'b'] : ['b', 'a', 'star'],
    });
  },
);
