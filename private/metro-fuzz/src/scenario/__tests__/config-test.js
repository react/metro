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

import type {ProjectConfig} from '../config';
import type {ConfigT} from 'metro-config';

import Choices from '../../Choices';
import {
  HASTE_IMPL,
  NOT_FUZZED,
  OPTIONS,
  SET_BY_THE_FUZZER,
  SET_PER_SERVER,
  allowsRequireContext,
  forwardsClientLogs,
  generateProjectConfig,
  globalPrefixOf,
  optionPathsOf,
  servesFromParentDirectory,
  usesReactNativeTransformer,
  watchesSharedFolder,
} from '../config';
import {SHARED_DIR} from '../types';
import {getDefaultConfig, loadConfig} from 'metro-config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function valueAt(config: ConfigT, optionPath: string): unknown {
  let value: unknown = config;
  for (const key of optionPath.split('.')) {
    value = value != null && typeof value === 'object' ? value[key] : undefined;
  }
  return value;
}

// Loads a configuration the way servers do: from the project's
// `metro.config.js`, with Metro's `loadConfig`, which validates it.
async function loadProjectConfig(config: ProjectConfig): Promise<ConfigT> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-fuzz-config-'));
  const projectRoot = path.join(root, 'project');
  fs.mkdirSync(projectRoot);
  // Metro resolves this when it loads the configuration.
  fs.writeFileSync(path.join(projectRoot, 'hasteImpl.js'), HASTE_IMPL);
  const configPath = path.join(projectRoot, 'metro.config.js');
  fs.writeFileSync(
    configPath,
    `const {getDefaultConfig} = require(${JSON.stringify(require.resolve('metro-config'))});
const {buildMetroConfig} = require(${JSON.stringify(require.resolve('../config'))});
module.exports = buildMetroConfig(
  __dirname,
  getDefaultConfig.getDefaultValues(__dirname),
  ${JSON.stringify(config)},
);
`,
  );
  return loadConfig({config: configPath});
}

describe('the configuration', () => {
  test("accounts for every option in Metro's default configuration, once", () => {
    expect(
      [
        ...Object.keys(OPTIONS),
        ...Object.keys(SET_BY_THE_FUZZER),
        ...Object.keys(SET_PER_SERVER),
        ...Object.keys(NOT_FUZZED),
      ].sort(),
    ).toEqual(optionPathsOf(getDefaultConfig.getDefaultValues('/project')));
  });

  test("takes Metro's defaults for an input of zero bytes", () => {
    expect(generateProjectConfig(new Choices(new Uint8Array(0)))).toEqual({});
  });

  test('names only known choices', () => {
    for (let i = 0; i < 100; i++) {
      const config = generateProjectConfig(
        new Choices(new Uint8Array(crypto.randomBytes(256))),
      );
      for (const [optionPath, name] of Object.entries(config)) {
        expect(Object.keys(OPTIONS[optionPath]?.choices ?? {})).toContain(name);
      }
    }
  });

  const choices = Object.entries(OPTIONS).flatMap(([optionPath, option]) =>
    Object.keys(option.choices).map(name => [optionPath, name]),
  );

  test.each(choices)(
    '%s: %s is a valid configuration that the runner reads correctly',
    async (optionPath, name) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const config = {[optionPath]: name};
      const loaded = await loadProjectConfig(config);
      // Metro warns about options it doesn't know.
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();

      // The project root as Metro resolved it, which on macOS and Windows can
      // differ from the temporary directory's name.
      const {projectRoot} = loaded;
      const defaults = getDefaultConfig.getDefaultValues(projectRoot);
      expect(valueAt(loaded, optionPath)).not.toEqual(
        valueAt(defaults, optionPath),
      );
      expect(globalPrefixOf(config)).toBe(loaded.transformer.globalPrefix);
      expect(watchesSharedFolder(config)).toBe(
        loaded.watchFolders.includes(path.join(projectRoot, '..', SHARED_DIR)),
      );
      expect(servesFromParentDirectory(config)).toBe(
        loaded.server.unstable_serverRoot === path.dirname(projectRoot),
      );
      expect(forwardsClientLogs(config)).toBe(loaded.server.forwardClientLogs);
      expect(allowsRequireContext(config)).toBe(
        loaded.transformer.unstable_allowRequireContext,
      );
      expect(usesReactNativeTransformer(config)).toBe(
        loaded.transformer.babelTransformerPath !==
          defaults.transformer.babelTransformerPath,
      );
    },
  );
});
