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

import type {
  BundlerResolution,
  ResolutionObservations,
} from '../../DeltaBundler/types';
import type {
  ObservationRecord,
  ObservedChanges,
} from '../../lib/ObservationIndex';
import type {ChangeEvent, HastePlugin} from 'metro-file-map';

import ObservationIndex, {getObservedChanges} from '../../lib/ObservationIndex';
import {createObservations} from './ModuleResolution';
import path from 'node:path';

type Entry = {
  resolution: BundlerResolution,
  // The modules given `resolution`, by the path each resolves from. Most
  // resolutions are given to one module, so a set is made only for a second.
  origins: string | Set<string>,
  // The number of change events applied before `resolution` was resolved.
  epoch: number,
  // Where the entry is held.
  readonly byPlatform: Map<string | symbol, Entry>,
  readonly platformKey: string | symbol,
};

const EMPTY: ReadonlyArray<string> = [];

function toArray(strings: ReadonlySet<string>): ReadonlyArray<string> {
  return strings.size === 0 ? EMPTY : Array.from(strings);
}

function toRecord({
  existence,
  content,
  haste,
}: ResolutionObservations): ObservationRecord {
  return {
    existence: toArray(existence),
    content: toArray(content),
    haste: haste == null ? null : Array.from(haste),
  };
}

function addOrigin(entry: Entry, origin: string): void {
  const {origins} = entry;
  if (typeof origins === 'string') {
    if (origins !== origin) {
      entry.origins = new Set([origins, origin]);
    }
  } else {
    origins.add(origin);
  }
}

export function getOrCreateMap<K1, K2, V>(
  map: Map<K1, Map<K2, V>>,
  key: K1,
): Map<K2, V> {
  let subMap = map.get(key);
  if (subMap == null) {
    subMap = new Map<K2, V>();
    map.set(key, subMap);
  }
  return subMap;
}

/**
 * The resolution cache with `resolver.unstable_incrementalResolution` on. It
 * holds each resolution with the modules given it. A change event removes the
 * resolutions it may invalidate, going by what each observed, and returns
 * their modules, for the graphs that hold them to revisit.
 */
export default class ResolutionCache {
  // By resolver options, then origin directory (or origin module, for a
  // virtual resolution), then dependency, then platform.
  readonly #entries: Map<
    string,
    Map<string, Map<string, Map<string | symbol, Entry>>>,
  > = new Map();
  readonly #observations: ObservationIndex<Entry> = new ObservationIndex();
  #epoch: number = 0;
  // Modules with a dependency that failed to resolve. A failure comes with no
  // record of what it observed.
  #failedOrigins: Set<string> = new Set();
  readonly #invalidatedModules: WeakMap<ChangeEvent, ReadonlySet<string>> =
    new WeakMap();
  readonly #hastePlugin: ?HastePlugin;

  // `hastePlugin` is the file map's, if it has one.
  constructor(hastePlugin: ?HastePlugin) {
    this.#hastePlugin = hastePlugin;
  }

  /**
   * Returns the resolution of a dependency of `originModulePath`, held or from
   * `resolve`, which records what it observes into the record it is given. A
   * resolution is held under `originKey`, or under `originModulePath` if it is
   * of a virtual module.
   */
  resolve(
    resolverOptionsKey: string,
    originKey: string,
    originModulePath: string,
    targetKey: string,
    platformKey: string | symbol,
    resolve: (observations: {...ResolutionObservations}) => BundlerResolution,
  ): BundlerResolution {
    const byOrigin = getOrCreateMap(this.#entries, resolverOptionsKey);
    let entry =
      this.#getCurrent(byOrigin.get(originKey), targetKey, platformKey) ??
      this.#getCurrent(byOrigin.get(originModulePath), targetKey, platformKey);

    if (entry == null) {
      const observations = createObservations();
      let resolution;
      try {
        resolution = resolve(observations);
      } catch (error) {
        this.#failedOrigins.add(originModulePath);
        throw error;
      }
      const record = toRecord(observations);
      const byPlatform = getOrCreateMap(
        getOrCreateMap(
          byOrigin,
          resolution.type === 'virtualModule' ? originModulePath : originKey,
        ),
        targetKey,
      );
      entry = byPlatform.get(platformKey);
      if (entry == null) {
        entry = {
          resolution,
          origins: originModulePath,
          epoch: this.#epoch,
          byPlatform,
          platformKey,
        };
        byPlatform.set(platformKey, entry);
      } else {
        // No change has invalidated the entry since the modules it holds were
        // given its resolution, so they are kept.
        entry.resolution = resolution;
        entry.epoch = this.#epoch;
      }
      this.#observations.set(entry, record);
    }
    addOrigin(entry, originModulePath);
    return entry.resolution;
  }

  // A resolution is given out only until the next change event, as from a
  // cache emptied by every event, so that revisiting a module corrects a
  // resolution that observed less than it depended on, e.g. by a custom
  // resolver that reads the file system directly.
  #getCurrent(
    byTarget: ?Map<string, Map<string | symbol, Entry>>,
    targetKey: string,
    platformKey: string | symbol,
  ): ?Entry {
    const entry = byTarget?.get(targetKey)?.get(platformKey);
    return entry != null && entry.epoch === this.#epoch ? entry : null;
  }

  /**
   * Applies a change event from the file map, once however often it is given.
   * Removes the resolutions it may invalidate, and returns their origins and
   * those of the failures it may fix.
   */
  invalidate(changeEvent: ChangeEvent): ReadonlySet<string> {
    const invalidated = this.#invalidatedModules.get(changeEvent);
    if (invalidated != null) {
      return invalidated;
    }
    const changes = getObservedChanges(changeEvent, this.#hastePlugin);
    const origins = new Set<string>();
    this.#epoch++;
    for (const entry of this.#observations.getInvalidated(changes)) {
      this.#observations.delete(entry);
      entry.byPlatform.delete(entry.platformKey);
      if (typeof entry.origins === 'string') {
        origins.add(entry.origins);
      } else {
        for (const origin of entry.origins) {
          origins.add(origin);
        }
      }
    }
    if (mayResolveFailures(changes)) {
      for (const origin of this.#failedOrigins) {
        origins.add(origin);
      }
      this.#failedOrigins = new Set();
    }
    this.#invalidatedModules.set(changeEvent, origins);
    return origins;
  }
}

// An addition or a removal may let a failed resolution succeed, and so may a
// change to a `package.json`.
function mayResolveFailures({
  addedOrRemoved,
  modified,
}: ObservedChanges): boolean {
  if (addedOrRemoved.size > 0) {
    return true;
  }
  for (const canonicalPath of modified) {
    if (path.basename(canonicalPath) === 'package.json') {
      return true;
    }
  }
  return false;
}
