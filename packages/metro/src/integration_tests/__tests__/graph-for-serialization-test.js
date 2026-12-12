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

import type {BundleOptions} from '../../shared/types';

const Metro = require('../../..');
const {getJsOutput} = require('../../DeltaBundler/Serializers/helpers/js');
const Server = require('../../Server').default;
const execBundle = require('../execBundle');
const {mergeConfig} = require('metro-config');
const path = require('node:path');
const nullthrows = require('nullthrows');

test('uses prefixed export helpers only when the prelude is included', async () => {
  const config = await Metro.loadConfig({
    config: require.resolve('../metro.config.js'),
  });
  const server = await Metro.runMetro(
    mergeConfig(config, {
      transformer: {unstable_treeShake: true, globalPrefix: 'app1'},
    }),
    {watch: false},
  );
  try {
    const options: BundleOptions = {
      ...Server.DEFAULT_BUNDLE_OPTIONS,
      entryFile: 'tree-shaking/index.js',
      dev: false,
      platform: null,
      minify: false,
    };
    const full = await server.build(options);
    const context = {};
    expect(execBundle(full.code, context)).toEqual({
      result: 'tree-shake-kept-marker',
    });
    expect(context).toHaveProperty('app1__metroExport');
    expect(context).not.toHaveProperty('__metroExport');

    const modules = await server.build({...options, modulesOnly: true});
    expect(modules.code).not.toContain('__metroExport');
    // Reuse the runtime, not its modules or shared export helper.
    execBundle('app1__c(); delete globalThis.app1__metroExport;', context);
    expect(execBundle(modules.code, context)).toEqual({
      result: 'tree-shake-kept-marker',
    });
  } finally {
    await server.end();
  }
});

test.each([
  {worker: 'metro-transform-worker', treeShaken: true},
  {
    worker:
      require.resolve('../basic_bundle/external-asset/wrapper-transformer'),
    treeShaken: false,
  },
])(
  'returns serializer-ready modules for worker $worker',
  async ({worker, treeShaken}) => {
    const config = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const server = await Metro.runMetro(
      mergeConfig(config, {
        transformerPath: worker,
        transformer: {unstable_treeShake: true},
      }),
      {watch: false},
    );

    try {
      const {graph, prepend} = await server.unstable_buildGraphForSerialization(
        {
          ...Server.DEFAULT_BUNDLE_OPTIONS,
          entryFile: 'tree-shaking/index.js',
          dev: false,
          platform: null,
        },
      );

      expect(prepend.length).toBeGreaterThan(0);
      const root = path.join(config.projectRoot, 'tree-shaking');
      const exportsModule = nullthrows(
        graph.dependencies.get(path.join(root, 'exports.js')),
      );
      const {code, lineCount, map} = getJsOutput(exportsModule).data;
      expect(code).toContain('__d(');
      expect(code).toContain('tree-shake-kept-marker');
      expect(code.includes('tree-shake-unused-marker')).toBe(!treeShaken);
      expect(graph.dependencies.has(path.join(root, 'unused-module.js'))).toBe(
        !treeShaken,
      );
      expect(lineCount).toBe(code.split('\n').length);
      expect(map).toBeDefined();
    } finally {
      await server.end();
    }
  },
);

test.each(['hermes-stable', 'hermes-canary'])(
  'does not run the JS minifier for finalized %s modules',
  async profile => {
    const config = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const server = await Metro.runMetro(
      mergeConfig(config, {transformer: {unstable_treeShake: true}}),
      {watch: false},
    );
    try {
      const build = async (minify: boolean) => {
        const {graph} = await server.unstable_buildGraphForSerialization({
          ...Server.DEFAULT_BUNDLE_OPTIONS,
          entryFile: 'tree-shaking/index.js',
          dev: false,
          platform: null,
          unstable_transformProfile: profile,
          minify,
        });
        const file = path.join(
          config.projectRoot,
          'tree-shaking',
          'exports.js',
        );
        return getJsOutput(nullthrows(graph.dependencies.get(file))).data.code;
      };
      expect(await build(true)).toEqual(await build(false));
    } finally {
      await server.end();
    }
  },
);
