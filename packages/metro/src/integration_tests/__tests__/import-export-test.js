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

async function build(entry, {liveBindings}) {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const {getTransformOptions} = config.transformer;
  return await Metro.runBuild(
    {
      ...config,
      transformer: {
        ...config.transformer,
        getTransformOptions: async (...args) => {
          const options = await getTransformOptions(...args);
          return {
            ...options,
            transform: {
              ...options.transform,
              unstable_liveBindings: liveBindings,
            },
          };
        },
      },
    },
    {entry},
  );
}

test('builds the same bundle with unstable_liveBindings', async () => {
  const snapshot = await build('import-export/index.js', {liveBindings: false});
  const live = await build('import-export/index.js', {liveBindings: true});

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
});
