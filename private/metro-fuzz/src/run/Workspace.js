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

import type {Content, Entry, Step} from '../scenario/types';

import {
  COOKIE_EXTENSION,
  OUTSIDE_DIR,
  PROJECT_DIR,
  SHARED_DIR,
} from '../scenario/types';
import {execFile} from 'node:child_process';
import {promises as fsp} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const COOKIE_DIRECTORY = '.metro-fuzz';
// Caches, logs and other state of the servers, outside every watched root.
export const STATE_DIR = '.fuzz-state';

/**
 * The scenario's directory on disk, and the file system operations its steps
 * describe. Operations are applied as a user or a tool would, and one that
 * fails (e.g. renaming something that no longer exists) is recorded and
 * skipped: the checks compare Metro with a fresh build of whatever is really
 * on disk.
 */
export default class Workspace {
  readonly root: string;
  readonly projectRoot: string;
  readonly sharedRoot: string;
  #cookieCount: number = 0;
  #temporaryCount: number = 0;

  constructor(root: string) {
    this.root = root;
    this.projectRoot = path.join(root, PROJECT_DIR);
    this.sharedRoot = path.join(root, SHARED_DIR);
  }

  static async create(): Promise<Workspace> {
    const root = await fsp.realpath(
      await fsp.mkdtemp(path.join(os.tmpdir(), 'metro-fuzz-')),
    );
    for (const dir of [PROJECT_DIR, SHARED_DIR, OUTSIDE_DIR]) {
      await fsp.mkdir(path.join(root, dir, COOKIE_DIRECTORY), {
        recursive: true,
      });
    }
    await fsp.mkdir(path.join(root, STATE_DIR));
    return new Workspace(root);
  }

  resolve(relativePath: string): string {
    return path.join(this.root, ...relativePath.split('/'));
  }

  async materialize(entries: ReadonlyArray<Entry>): Promise<Array<string>> {
    const errors = [];
    for (const entry of entries) {
      let error;
      switch (entry.kind) {
        case 'file':
          error = await this.apply({
            type: 'write',
            path: entry.path,
            content: entry.content,
            method: 'in-place',
          });
          break;
        case 'symlink':
          error = await this.apply({
            type: 'symlink',
            path: entry.path,
            target: entry.target,
          });
          break;
        case 'dir':
          error = await this.apply({type: 'mkdir', path: entry.path});
          break;
      }
      if (error != null) {
        errors.push(error);
      }
    }
    return errors;
  }

  /** Applies a file system step, returning why it failed, if it did. */
  async apply(step: Step): Promise<?string> {
    try {
      switch (step.type) {
        case 'write':
          await this.#write(this.resolve(step.path), step.content, step.method);
          break;
        case 'remove':
          await fsp.rm(this.resolve(step.path), {recursive: true, force: true});
          break;
        case 'rename': {
          const to = this.resolve(step.to);
          await fsp.mkdir(path.dirname(to), {recursive: true});
          await fsp.rename(this.resolve(step.from), to);
          break;
        }
        case 'mkdir':
          await fsp.mkdir(this.resolve(step.path), {recursive: true});
          break;
        case 'symlink': {
          const linkPath = this.resolve(step.path);
          await fsp.mkdir(path.dirname(linkPath), {recursive: true});
          await fsp.rm(linkPath, {recursive: true, force: true});
          await fsp.symlink(
            step.target.replace(/^\$ROOT\//, this.root + path.sep),
            linkPath,
          );
          break;
        }
        case 'touch': {
          const now = new Date();
          await fsp.utimes(this.resolve(step.path), now, now);
          break;
        }
        case 'chmod': {
          const filePath = this.resolve(step.path);
          if (!(await fsp.lstat(filePath)).isFile()) {
            throw new Error('not a regular file');
          }
          await fsp.chmod(filePath, step.readable ? 0o644 : 0);
          break;
        }
        default:
          throw new Error(`Not a file system step: ${step.type}`);
      }
      return null;
    } catch (error: unknown) {
      return `${step.type} ${step.path ?? step.from ?? ''}: ${errorCode(error)}`;
    }
  }

  /**
   * Writes a new file into each watched root, for each subject to observe. A
   * subject that serves the file has seen every change made before it, as far
   * as its watcher keeps events in order. Returns the files' URL paths.
   */
  async writeCookies(includeShared: boolean): Promise<Array<string>> {
    const name = `cookie-${++this.#cookieCount}.${COOKIE_EXTENSION}`;
    const roots = [[PROJECT_DIR, '[metro-project]']];
    if (includeShared) {
      // The project root is the first watch folder, so this is the second.
      roots.push([SHARED_DIR, '[metro-watchFolders]/1']);
    }
    const urlPaths = [];
    for (const [dir, urlPrefix] of roots) {
      await this.#write(
        path.join(this.root, dir, COOKIE_DIRECTORY, name),
        name,
        'rename',
      );
      urlPaths.push(`/${urlPrefix}/${COOKIE_DIRECTORY}/${name}`);
    }
    return urlPaths;
  }

  async destroy(): Promise<void> {
    // Files made unreadable by `chmod` steps must be removable.
    await new Promise(resolve =>
      execFile('chmod', ['-R', 'u+rwX', this.root], () => resolve()),
    );
    await fsp.rm(this.root, {recursive: true, force: true});
  }

  async #write(
    filePath: string,
    content: Content,
    method: 'rename' | 'in-place' | 'two-halves',
  ): Promise<void> {
    const data =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.from(content.base64, 'base64');
    await fsp.mkdir(path.dirname(filePath), {recursive: true});
    switch (method) {
      case 'in-place':
        await fsp.writeFile(filePath, data);
        break;
      case 'rename': {
        // Named like an editor's backup, with an extension Metro ignores.
        const temporary = path.join(
          path.dirname(filePath),
          `.${path.basename(filePath)}.${++this.#temporaryCount}~`,
        );
        await fsp.writeFile(temporary, data);
        await fsp.rename(temporary, filePath);
        break;
      }
      case 'two-halves': {
        const half = Math.floor(data.length / 2);
        await fsp.writeFile(filePath, data.subarray(0, half));
        await new Promise(resolve => setTimeout(resolve, 20));
        await fsp.appendFile(filePath, data.subarray(half));
        break;
      }
    }
  }
}

// The code of a Node.js file system error, such as `ENOENT`.
function errorCode(error: unknown): string {
  if (error != null && typeof error === 'object') {
    if (typeof error.code === 'string') {
      return error.code;
    }
    if (typeof error.message === 'string') {
      return error.message;
    }
  }
  return String(error);
}
