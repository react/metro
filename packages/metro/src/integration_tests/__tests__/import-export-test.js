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

// Where `cachedRequires` is set, Hermes compiles a `require` of a literal
// module ID to a lookup that caches the first result.
async function build(
  entry,
  {
    cachedRequires,
    inlineRequires,
    liveBindings,
    polyfills = [],
    transformer,
    ...buildOptions
  },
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
        unstable_inlineDependencyMap: cachedRequires === true,
      },
      transformer: {
        ...config.transformer,
        ...transformer,
        ...(cachedRequires === true
          ? {unstable_dependencyMapReservedName: '_$$_DEPENDENCY_MAP'}
          : null),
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
      ...buildOptions,
      customTransformOptions: {
        unstable_liveBindings: liveBindings,
        ...(cachedRequires === true
          ? {unstable_staticHermesOptimizedRequire: true}
          : null),
      },
      entry,
    },
  );
}

// Runs a bundle built with `cachedRequires` as Hermes does: within a module
// factory, a `require` returns what the first `require` of the same module
// returned anywhere in the bundle.
function execBundleWithCachedRequires(code) {
  const cache = new Map();
  return execBundle(code, {
    $SHBuiltin: {
      moduleFactory:
        (id, factory) =>
        (global, require, ...rest) => {
          const cachedRequire = moduleId => {
            if (!cache.has(moduleId)) {
              cache.set(moduleId, require(moduleId));
            }
            return cache.get(moduleId);
          };
          return factory(
            global,
            Object.assign(cachedRequire, require),
            ...rest,
          );
        },
    },
  });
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

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  'reads exports that their module reassigns through re-exports with unstable_liveBindings (dev: %s, inline requires: %s)',
  async (dev, inlineRequires) => {
    const result = await build('import-export-reassigned/index.js', {
      dev,
      inlineRequires,
      liveBindings: true,
    });

    expect(execBundle(result.code).default).toEqual([1, 1, 1]);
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

const PADDED_REQUIRE = /\brequire +\(\d+ *\)/g;

test('with unstable_liveBindings, requires default and namespace imports of ES modules where requires are cached', async () => {
  const {code} = await build('import-export-default/index.js', {
    cachedRequires: true,
    dev: false,
    liveBindings: true,
    minify: false,
  });

  // The default imports of ./esm and ./cycle-a and the namespace import of
  // ./esm are rewritten, which leaves those of ./cjs.
  expect(code.match(PADDED_REQUIRE)).toHaveLength(3);
  expect(code.match(/_\$\$_IMPORT_DEFAULT\(\d+ *\)/g)).toHaveLength(1);
  expect(code.match(/_\$\$_IMPORT_ALL\(\d+ *\)/g)).toHaveLength(1);
  const {default: result, update} = execBundleWithCachedRequires(code);
  expect(result).toEqual({
    after: 'updated',
    before: 'initial',
    cjs: {default: 'not the default export', name: 'cjs'},
    cycle: 'a',
    namespaces: {cjs: 'cjs', esm: 'updated'},
  });
  expect(update).toEqual(expect.any(Function));
});

test.each([
  ['where requires are not cached', {dev: false}],
  ['when minifying', {cachedRequires: true, dev: false, minify: true}],
  ['in development', {cachedRequires: true, dev: true}],
])(
  'with unstable_liveBindings, keeps the helpers for default and namespace imports %s',
  async (_, buildOptions) => {
    const {code} = await build('import-export-default/index.js', {
      minify: false,
      ...buildOptions,
      liveBindings: true,
    });

    expect(code.match(PADDED_REQUIRE)).toBe(null);
    const execute =
      buildOptions.cachedRequires === true
        ? execBundleWithCachedRequires
        : execBundle;
    expect(execute(code).default).toMatchObject({
      after: 'updated',
      before: 'initial',
      cycle: 'a',
      namespaces: {cjs: 'cjs', esm: 'updated'},
    });
  },
);

test('with unstable_liveBindings, requires an ES module that replaces its exports and runs no other code', async () => {
  const {code} = await build('import-export-default/mixed-early-index.js', {
    cachedRequires: true,
    dev: false,
    inlineRequires: true,
    liveBindings: true,
    minify: false,
  });

  expect(code.match(PADDED_REQUIRE)).toHaveLength(1);
  expect(execBundleWithCachedRequires(code).read()).toBe('helper');
});

// In each, a `require` in the reader gives the exports as they were when the
// hook ran, while the module was loading.
test.each([
  ['after a call', 'mixed-index.js', [undefined, 'replaced']],
  [
    'and makes a call before it marks them',
    'mixed-late-marker-index.js',
    ['function', 'function'],
  ],
  [
    'after it requires a module that makes a call',
    'mixed-requires-call-index.js',
    ['helper', 'function'],
  ],
])(
  'with unstable_liveBindings, keeps the helper for an ES module that replaces its exports %s',
  async (_, entry, expected) => {
    const {code} = await build(`import-export-default/${entry}`, {
      cachedRequires: true,
      dev: false,
      inlineRequires: true,
      liveBindings: true,
      minify: false,
    });

    expect(execBundleWithCachedRequires(code).readAll()).toEqual(expected);
    expect(code.match(PADDED_REQUIRE)).toBe(null);
  },
);

test('with unstable_liveBindings, requires an ES module that replaces its exports after it requires modules that run no other code', async () => {
  const {code} = await build('import-export-default/mixed-requires-index.js', {
    cachedRequires: true,
    dev: false,
    inlineRequires: true,
    liveBindings: true,
    minify: false,
  });

  expect(code.match(PADDED_REQUIRE)).toHaveLength(1);
  expect(execBundleWithCachedRequires(code).read()).toBe('helper');
});

test('with unstable_liveBindings, keeps the helper for an ES module with a function that replaces its exports', async () => {
  const {code} = await build('import-export-default/mixed-function-index.js', {
    cachedRequires: true,
    dev: false,
    inlineRequires: true,
    liveBindings: true,
    minify: false,
  });

  expect(execBundleWithCachedRequires(code).read()).toBe('second');
  expect(code.match(PADDED_REQUIRE)).toBe(null);
});

test('with unstable_liveBindings, keeps the helper where require may be a local binding', async () => {
  const {code} = await build('import-export-default/shadowed-require.js', {
    cachedRequires: true,
    dev: false,
    inlineRequires: true,
    liveBindings: true,
    minify: false,
  });

  expect(code.match(PADDED_REQUIRE)).toBe(null);
  const {shadowed, unshadowed} = execBundleWithCachedRequires(code);
  expect([shadowed(null), unshadowed()]).toEqual(['initial', 'initial']);
});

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

test.each([[true], [false]])(
  'has the module system mark ES modules with unstable_liveBindings (dev: %s)',
  async dev => {
    const entry = 'import-export-marker/index.js';
    const options = {dev, minify: false};
    const live = await build(entry, {...options, liveBindings: true});
    const snapshot = await build(entry, {...options, liveBindings: false});

    // The arguments of each define call after the dependency map, which are
    // the module's flags, then in development its name.
    const defineCallEndings = code =>
      Array.from(
        code.matchAll(/^\},\d+(?:,(?:\[[\d,]*\]|null)(?:,(.*))?)?\);$/gm),
        match => match[1],
      );
    const inlineMarker = /Object\.defineProperty\(exports, '__esModule', \{/g;
    // The four that are ES modules have the flag, and the three of those that
    // export only their own bindings have the flag for that too.
    const names = ['index', 'cjs', 'cjs-marked', 'cycle-a', 'cycle-b', 'esm'];
    const flags = [6, 0, 0, 2, 6, 6];
    expect(defineCallEndings(live.code)).toEqual(
      names.map((name, i) =>
        dev
          ? `${flags[i]},"import-export-marker/${name}.js"`
          : flags[i] === 0
            ? undefined
            : String(flags[i]),
      ),
    );
    expect(live.code.match(inlineMarker)).toBe(null);
    expect(defineCallEndings(snapshot.code)).toEqual(
      names.map(name =>
        dev ? `"import-export-marker/${name}.js"` : undefined,
      ),
    );
    expect(snapshot.code.match(inlineMarker)).toHaveLength(4);

    // The bundle's objects are from another realm.
    const exported = code => JSON.parse(JSON.stringify(execBundle(code)));
    const descriptor = {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false,
    };
    const expected = {
      cjs: {
        default: {named: 'cjs: NAMED'},
        isMarked: false,
        namespaceKeys: ['named', 'default'],
      },
      cycle: {
        afterLoading: 'cycle-a: DEFAULT',
        whileLoading: {defaultExport: 'undefined', isMarked: true},
      },
      esm: {
        default: 'esm: DEFAULT',
        descriptor,
        namespaceKeys: ['named', 'default'],
      },
      marked: {
        default: 'cjs-marked: DEFAULT',
        descriptor: {
          configurable: true,
          enumerable: true,
          value: true,
          writable: true,
        },
      },
    };
    expect(exported(live.code).default).toEqual(expected);
    // A snapshot of a default import in a cycle is taken before it's defined.
    expect(exported(snapshot.code).default).toEqual({
      ...expected,
      cycle: {whileLoading: expected.cycle.whileLoading},
    });
  },
);
