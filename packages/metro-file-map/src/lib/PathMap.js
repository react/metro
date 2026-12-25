/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

import * as path from 'node:path';

/**
 * A map keyed by normalized absolute path that can list the keys beneath a
 * directory. The first listing visits every key, and later ones only the keys
 * they return.
 */
export class PathMap<T> {
  readonly #entries: Map<string, T> = new Map();
  #childrenByParent: ?Map<string, Set<string>> = null;

  get(key: string): T | void {
    return this.#entries.get(key);
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  keys(): Array<string> {
    return [...this.#entries.keys()];
  }

  keysBeneath(dir: string): Array<string> {
    let children = this.#childrenByParent;
    if (children == null) {
      children = new Map<string, Set<string>>();
      for (const key of this.#entries.keys()) {
        addToParents(children, key);
      }
      this.#childrenByParent = children;
    }
    const keys = [];
    const parents = [dir];
    for (const parent of parents) {
      for (const child of children.get(parent) ?? []) {
        if (this.#entries.has(child)) {
          keys.push(child);
        }
        parents.push(child);
      }
    }
    return keys;
  }

  set(key: string, value: T): void {
    this.#entries.set(key, value);
    if (this.#childrenByParent != null) {
      addToParents(this.#childrenByParent, key);
    }
  }

  delete(key: string): boolean {
    const deleted = this.#entries.delete(key);
    const children = this.#childrenByParent;
    if (!deleted || children == null) {
      return deleted;
    }
    let child = key;
    while (!this.#entries.has(child) && !children.has(child)) {
      const parent = path.dirname(child);
      const siblings = children.get(parent);
      if (siblings == null) {
        break;
      }
      siblings.delete(child);
      if (siblings.size > 0) {
        break;
      }
      children.delete(parent);
      child = parent;
    }
    return true;
  }
}

function addToParents(children: Map<string, Set<string>>, key: string): void {
  let child = key;
  let parent = path.dirname(child);
  while (parent !== child) {
    const siblings = children.get(parent);
    if (siblings != null) {
      siblings.add(child);
      return;
    }
    children.set(parent, new Set([child]));
    child = parent;
    parent = path.dirname(child);
  }
}
