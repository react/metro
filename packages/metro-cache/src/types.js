/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

// Facts about the Metro instance using a store, fixed for that instance's
// lifetime.
export type CacheStoreInitOptions = Readonly<{
  // Hash of everything shared by all of the instance's cache keys: the Metro
  // version, `cacheVersion`, the transformer and its configuration.
  globalCacheKey: string,
  projectRoot: string,
}>;

export interface CacheStore<T> {
  name?: string;
  init?: (options: CacheStoreInitOptions) => void | Promise<void>;
  get(key: Buffer): ?T | Promise<?T>;
  set(key: Buffer, value: T): void | Promise<void>;
  clear(): void | Promise<void>;
}
