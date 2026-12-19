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

// Where `cachedRequires` is set, Hermes compiles a `require` of a literal
// module ID to a lookup that caches the first result.
async function build(
  entry,
  {cachedRequires, inlineRequires, liveBindings, transformer, ...buildOptions},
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
              unstable_liveBindings:
                typeof liveBindings === 'function'
                  ? liveBindings(args[0])
                  : liveBindings,
            },
          };
        },
      },
    },
    {
      ...buildOptions,
      ...(cachedRequires === true
        ? {
            customTransformOptions: {
              unstable_staticHermesOptimizedRequire: true,
            },
          }
        : null),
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

test('builds the module system with the transform options of the bundle', async () => {
  const calls = [];
  const result = await build('import-export-cycle/index.js', {
    liveBindings: entryPoints => {
      calls.push(entryPoints);
      return true;
    },
  });

  // One call, with the absolute path of the bundle's entry point, as without
  // live bindings.
  expect(calls).toEqual([
    [require.resolve('../basic_bundle/import-export-cycle/index.js')],
  ]);
  expect(execBundle(result.code).default).toEqual(['a', 'D', 'a', 'D', 'a']);
});

const PADDED_REQUIRE = /\brequire +\(\d+ *\)/g;

test('with unstable_liveBindings, requires default imports of ES modules where requires are cached', async () => {
  const {code} = await build('import-export-default/index.js', {
    cachedRequires: true,
    dev: false,
    liveBindings: true,
    minify: false,
  });

  // The default imports of ./esm and ./cycle-a are rewritten, which leaves
  // that of ./cjs.
  expect(code.match(PADDED_REQUIRE)).toHaveLength(2);
  expect(code.match(/_\$\$_IMPORT_DEFAULT\(\d+ *\)/g)).toHaveLength(1);
  const {default: result, update} = execBundleWithCachedRequires(code);
  expect(result).toEqual({
    after: 'updated',
    before: 'initial',
    cjs: {default: 'not the default export', name: 'cjs'},
    cycle: 'a',
  });
  expect(update).toEqual(expect.any(Function));
});

test.each([
  ['where requires are not cached', {dev: false}],
  ['when minifying', {cachedRequires: true, dev: false, minify: true}],
  ['in development', {cachedRequires: true, dev: true}],
])(
  'with unstable_liveBindings, keeps the helper for default imports %s',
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

test('with unstable_liveBindings, keeps the helper for an ES module that replaces its exports after it requires a module that makes a call', async () => {
  const {code} = await build(
    'import-export-default/mixed-requires-call-index.js',
    {
      cachedRequires: true,
      dev: false,
      inlineRequires: true,
      liveBindings: true,
      minify: false,
    },
  );

  // The hook ran while ./mixed-requires-call was loading, when a `require`
  // in ./mixed-requires-call-reader caches the exports that are then replaced.
  expect(execBundleWithCachedRequires(code).readAll()).toEqual([
    'helper',
    'function',
  ]);
  expect(code.match(PADDED_REQUIRE)).toBe(null);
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
    // The four that are ES modules have the flag.
    const names = ['index', 'cjs', 'cjs-marked', 'cycle-a', 'cycle-b', 'esm'];
    const flags = [2, 0, 0, 2, 2, 2];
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
