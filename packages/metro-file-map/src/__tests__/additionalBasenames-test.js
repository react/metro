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

import type {BuildParameters} from '../flow-types';

import FileMap, {NoopCacheManager} from '../index';
import fs from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-file-map-names-'));
});

afterEach(() => {
  fs.rmSync(rootDir, {recursive: true, force: true});
});

function fileMapWith(
  additionalBasenames?: ReadonlyArray<string>,
  onBuildParameters: (buildParameters: BuildParameters) => void = () => {},
): FileMap {
  return new FileMap({
    additionalBasenames,
    extensions: ['js'],
    healthCheck: {enabled: false, interval: 0, timeout: 0, filePrefix: ''},
    maxWorkers: 1,
    retainAllFiles: false,
    rootDir,
    roots: [rootDir],
    useWatchman: false,
    cacheManagerFactory: opts => {
      onBuildParameters(opts.buildParameters);
      return new NoopCacheManager();
    },
  });
}

test('lists each basename once, sorted, in the build parameters', () => {
  let buildParameters: ?BuildParameters = null;
  fileMapWith(['OWNERS', 'BUCK', 'OWNERS'], params => {
    buildParameters = params;
  });
  expect(buildParameters?.additionalBasenames).toEqual(['BUCK', 'OWNERS']);
});

test('lists no basenames in the build parameters when none are given', () => {
  let buildParameters: ?BuildParameters = null;
  fileMapWith(undefined, params => {
    buildParameters = params;
  });
  expect(buildParameters?.additionalBasenames).toEqual([]);
});

test('includes files by basename regardless of extension', async () => {
  fs.mkdirSync(path.join(rootDir, 'app'));
  for (const name of ['index.js', 'BUCK', 'NOTBUCK', 'README']) {
    fs.writeFileSync(path.join(rootDir, 'app', name), '');
  }
  const fileMap = fileMapWith(['BUCK']);
  try {
    const {fileSystem} = await fileMap.build();
    expect(new Set(fileSystem.getAllFiles())).toEqual(
      new Set([
        path.join(rootDir, 'app', 'index.js'),
        path.join(rootDir, 'app', 'BUCK'),
      ]),
    );
  } finally {
    await fileMap.end();
  }
});
