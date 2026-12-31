/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import crypto from 'node:crypto';

export const LOADED_MODULES_URL_PARAM = 'unstable_loadedModules';

type LoadedModuleSet = Readonly<{
  moduleIds: ReadonlySet<number>,
  parent: ?LoadedModuleSet,
}>;

/**
 * The sets of module IDs that clients have defined by evaluating a bundle, by
 * a key derived from their content. A bundle passes the key of its own set in
 * the URLs of its async bundles, so that they can leave those modules out.
 */
export default class LoadedModules {
  readonly #sets: Map<string, LoadedModuleSet> = new Map();

  add(moduleIds: Iterable<number>, parentKey: ?string): string {
    const parent = parentKey != null ? this.#sets.get(parentKey) : null;
    const sortedIds = Array.from(moduleIds).sort((a, b) => a - b);
    const key = crypto
      .createHash('sha1')
      .update(`${parent != null ? (parentKey ?? '') : ''}:${sortedIds.join()}`)
      .digest('hex');
    if (!this.#sets.has(key)) {
      this.#sets.set(key, {moduleIds: new Set(sortedIds), parent});
    }
    return key;
  }

  has(key: string, moduleId: number): boolean {
    let set: ?LoadedModuleSet = this.#sets.get(key);
    while (set != null) {
      if (set.moduleIds.has(moduleId)) {
        return true;
      }
      set = set.parent;
    }
    return false;
  }
}
