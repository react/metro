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

import type {CacheStore} from 'metro-cache';

import crypto from 'node:crypto';
import fs from 'node:fs';

export type CacheLogEntry = Readonly<{
  // The cache key and a hash of the value, in hex.
  key: string,
  value: string,
  // Which server, and whether it wrote the value or read it from the cache.
  server: string,
  event: 'set' | 'hit',
}>;

/**
 * A cache store that logs every value written to or read from it, keyed by
 * cache key, so the fuzzer can check that a key never stands for two
 * different values: the documented promise that keys cover everything a
 * transform depends on. Without a store to wrap, it misses every read, so the
 * server transforms every file and logs what it wrote.
 */
export default class RecordingStore<T> implements CacheStore<T> {
  readonly #inner: ?CacheStore<T>;
  readonly #logPath: string;
  readonly #server: string;

  constructor(inner: ?CacheStore<T>, logPath: string, server: string) {
    this.#inner = inner;
    this.#logPath = logPath;
    this.#server = server;
  }

  async get(key: Buffer): Promise<?T> {
    const value = this.#inner == null ? null : await this.#inner.get(key);
    if (value != null) {
      this.#record(key, value, 'hit');
    }
    return value;
  }

  async set(key: Buffer, value: T): Promise<void> {
    this.#record(key, value, 'set');
    await this.#inner?.set(key, value);
  }

  async clear(): Promise<void> {
    await this.#inner?.clear();
  }

  #record(key: Buffer, value: T, event: 'set' | 'hit'): void {
    const entry: CacheLogEntry = {
      key: key.toString('hex'),
      value: crypto
        .createHash('sha1')
        // Values are Buffers or JSON.
        .update(
          value instanceof Buffer
            ? value
            : Buffer.from(JSON.stringify(value) ?? 'undefined'),
        )
        .digest('hex'),
      server: this.#server,
      event,
    };
    // A short line appended in one write is not interleaved with others.
    fs.appendFileSync(this.#logPath, JSON.stringify(entry) + '\n');
  }
}

export function readCacheLog(logPath: string): Array<CacheLogEntry> {
  let text;
  try {
    text = fs.readFileSync(logPath, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter(line => line !== '')
    .map(line => JSON.parse(line));
}
