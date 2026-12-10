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

import type {SubjectOptions} from '../scenario/types';
import type {InputConfigT} from 'metro-config';

import RecordingStore from './RecordingStore';
import {FileStore} from 'metro-cache';
import path from 'node:path';

export type ServerRole =
  | Readonly<{kind: 'subject', index: number, options: SubjectOptions}>
  // A fresh build: no cache read, nothing watched, no state kept.
  | Readonly<{kind: 'reference', runId: string}>;

/**
 * What a server adds to the project's `metro.config.js`. Subjects differ only
 * in options documented to affect performance, so all of them must produce
 * what the reference, a fresh build that reads no cache, produces.
 */
export function serverOverrides(
  workspaceRoot: string,
  role: ServerRole,
): InputConfigT {
  const stateDir = path.join(workspaceRoot, '.fuzz-state');
  const cacheLog = path.join(stateDir, 'transform-cache.jsonl');
  if (role.kind === 'reference') {
    return {
      resetCache: true,
      maxWorkers: 1,
      cacheStores: [new RecordingStore(null, cacheLog, 'reference')],
      fileMapCacheDirectory: path.join(stateDir, `reference-${role.runId}`),
      resolver: {useWatchman: false},
      watcher: {unstable_autoSaveCache: {enabled: false}},
    };
  }
  const {options} = role;
  return {
    maxWorkers: options.maxWorkers,
    stickyWorkers: options.stickyWorkers,
    cacheStores: options.transformCache
      ? [
          new RecordingStore(
            new FileStore({root: path.join(stateDir, 'transform-cache')}),
            cacheLog,
            `subject-${role.index}`,
          ),
        ]
      : [],
    fileMapCacheDirectory: path.join(stateDir, `file-map-${role.index}`),
    resolver: {useWatchman: options.useWatchman},
    transformer: {
      unstable_shareTransformResults: options.shareTransformResults,
      unstable_workerThreads: options.workerThreads,
    },
    watcher: {
      unstable_lazySha1: options.lazySha1,
      unstable_autoSaveCache: {enabled: options.autoSaveFileMap},
    },
  };
}

/**
 * The environment every Metro process in a scenario runs with. The project's
 * configuration files resolve Metro, its transformers and Babel plugins from
 * the fuzzer's own dependencies.
 */
export function metroEnvironment(): {[key: string]: string} {
  return {
    METRO_FUZZ_PLUGIN_ROOT: path.resolve(__dirname, '..', '..'),
  };
}
