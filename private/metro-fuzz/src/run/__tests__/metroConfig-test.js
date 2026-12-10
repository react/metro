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

import type {ServerRole} from '../metroConfig';

import {SET_PER_SERVER, optionPathsOf} from '../../scenario/config';
import {serverOverrides} from '../metroConfig';
import {getDefaultConfig} from 'metro-config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('servers set only the options listed as set per server', () => {
  const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-fuzz-'));
  const roles: ReadonlyArray<ServerRole> = [
    {kind: 'reference', runId: '1'},
    {
      kind: 'subject',
      index: 0,
      options: {
        useWatchman: true,
        maxWorkers: 2,
        stickyWorkers: true,
        lazySha1: true,
        autoSaveFileMap: true,
        shareTransformResults: true,
        workerThreads: true,
        transformCache: true,
        terminal: true,
      },
    },
  ];
  // Options Metro has no default for, such as cache directories, aren't
  // fuzzed either way.
  const metroOptions = new Set(
    optionPathsOf(getDefaultConfig.getDefaultValues(workspaceRoot)),
  );
  for (const role of roles) {
    for (const optionPath of optionPathsOf(
      serverOverrides(workspaceRoot, role),
    )) {
      if (metroOptions.has(optionPath)) {
        expect(Object.keys(SET_PER_SERVER)).toContain(optionPath);
      }
    }
  }
});
