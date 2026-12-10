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

import type {ProjectConfig} from './config';

export type {ProjectConfig};

/**
 * A scenario is plain JSON: everything the runner does, and nothing about how
 * it was generated. Paths are POSIX paths relative to the scenario's root
 * directory, which holds the project root (`project/`), a watch folder
 * (`shared/`) and a directory Metro is never told about (`outside/`).
 */
export type Scenario = Readonly<{
  config: ProjectConfig,
  subjects: ReadonlyArray<SubjectOptions>,
  targets: ReadonlyArray<BundleTarget>,
  // CLI commands run whenever the scenario settles.
  cli: ReadonlyArray<CliProbe>,
  files: ReadonlyArray<Entry>,
  steps: ReadonlyArray<Step>,
}>;

export type Entry =
  | Readonly<{kind: 'file', path: string, content: Content}>
  | Readonly<{kind: 'symlink', path: string, target: string}>
  | Readonly<{kind: 'dir', path: string}>;

/**
 * File contents. Text is written as UTF-8; `base64` holds arbitrary bytes,
 * e.g. binary assets and text in other encodings.
 */
export type Content = string | Readonly<{base64: string}>;

/**
 * How a write reaches the disk, as different editors and tools do it:
 * replacing the file by renaming a temporary one over it, rewriting it in
 * place, or rewriting it in two halves with a pause between them.
 */
export type WriteMethod = 'rename' | 'in-place' | 'two-halves';

export type Step =
  | Readonly<{
      type: 'write',
      path: string,
      content: Content,
      method: WriteMethod,
    }>
  // A file, a symlink or a whole directory.
  | Readonly<{type: 'remove', path: string}>
  | Readonly<{type: 'rename', from: string, to: string}>
  | Readonly<{type: 'mkdir', path: string}>
  // Creates the symlink, replacing whatever is at `path`.
  | Readonly<{type: 'symlink', path: string, target: string}>
  // Updates the modification time without changing the contents.
  | Readonly<{type: 'touch', path: string}>
  | Readonly<{type: 'chmod', path: string, readable: boolean}>
  | Readonly<{type: 'sleep', ms: number}>
  // A request that the runner doesn't wait for, optionally abandoned by the
  // client after `abortAfterMs`.
  | Readonly<{
      type: 'request',
      subject: number,
      target: number,
      kind: 'bundle' | 'map' | 'assets',
      abortAfterMs: ?number,
    }>
  // Waits for every subject to observe the file system as it is now, then
  // checks the settled properties.
  | Readonly<{type: 'settle'}>
  | Readonly<{type: 'kill', subject: number, signal: 'SIGKILL' | 'SIGTERM'}>
  | Readonly<{type: 'restart', subject: number}>
  // Loads a development bundle into an app that keeps it up to date over
  // `/hot`, or closes the subject's apps.
  | Readonly<{type: 'connect', subject: number, target: number}>
  | Readonly<{type: 'disconnect', subject: number}>
  // Sends a message over `/hot`, as a client might, and disconnects.
  | Readonly<{type: 'hot-message', subject: number, message: string}>
  // Sends a console message over `/hot`, as an app does.
  | Readonly<{
      type: 'log',
      subject: number,
      level: 'log' | 'info' | 'warn' | 'error' | 'debug',
      data: ReadonlyArray<string>,
    }>;

/**
 * How one server under test runs. These options are documented to change
 * only performance, so every subject must produce the same output as a fresh
 * build.
 */
export type SubjectOptions = Readonly<{
  useWatchman: boolean,
  maxWorkers: number,
  stickyWorkers: boolean,
  lazySha1: boolean,
  autoSaveFileMap: boolean,
  shareTransformResults: boolean,
  workerThreads: boolean,
  // Whether the subject reads and writes the scenario's shared transform
  // cache, which persists across its restarts and is shared with other
  // subjects.
  transformCache: boolean,
  // Whether the subject also writes Metro's own terminal output, to a pipe.
  terminal: boolean,
}>;

export type BundleTarget = Readonly<{
  // Relative to the project root, with its extension.
  entry: string,
  platform: ?string,
  dev: boolean,
  minify: boolean,
  lazy: boolean,
  excludeSource: boolean,
  sourcePaths: 'absolute' | 'url-server',
}>;

/**
 * A `metro` CLI command, run against a target's entry point with the
 * target's options, whose output must agree with what a fresh server serves.
 */
export type CliProbe = Readonly<{
  command: 'build' | 'get-dependencies',
  target: number,
  maxWorkers: ?number,
  resetCache: boolean,
}>;

// The extension of the files the runner writes to learn when a server has
// seen every change before them.
export const COOKIE_EXTENSION = 'fuzzcookie';

export const PROJECT_DIR = 'project';
export const SHARED_DIR = 'shared';
export const OUTSIDE_DIR = 'outside';
