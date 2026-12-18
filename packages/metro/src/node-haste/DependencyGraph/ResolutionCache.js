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
import type {ObservedChanges} from '../../lib/ObservationIndex';
import type {ChangeEvent, HastePlugin} from 'metro-file-map';

import ObservationIndex, {getObservedChanges} from '../../lib/ObservationIndex';
import {createObservations} from './ModuleResolution';
import path from 'node:path';
import nullthrows from 'nullthrows';

type Entry = {
  resolution: BundlerResolution,
  // The modules given `resolution`, by the path each resolves from. Most
  // resolutions are given to one module, so a set is made only for a second.
  origins: string | Set<string>,
  // The number of change events received before `resolution` was resolved.
  epoch: number,
  // Where the entry is held.
  readonly byPlatform: Map<string | symbol, Entry>,
  readonly platformKey: string | symbol,
};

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
 * holds each resolution with the modules given it. Change events remove the
 * resolutions they may invalidate, going by what each observed, and return
 * their modules, for the graphs that hold them to revisit. Events are applied
 * together, once their modules or a resolution are needed.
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
  readonly #invalidatedModules: WeakMap<ChangeEvent, Iterable<string>> =
    new WeakMap();
  // Changes not yet applied to the held resolutions. Applying them is a scan
  // of every record, so it waits until a resolution or an invalidated module
  // is needed, and a burst of events, e.g. an install, costs one scan.
  #pending: ?Batch = null;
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
    // A held entry may be overwritten below, which loses what it observed.
    if (this.#pending != null) {
      this.#applyPending();
    }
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
      this.#observations.set(entry, observations);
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
   * Records a change event from the file map, once however often it is given.
   * Returns the origins of the resolutions it may invalidate and of the
   * failures it may fix, found and removed when first iterated. Events
   * recorded between two scans share one result.
   */
  invalidate(changeEvent: ChangeEvent): Iterable<string> {
    const invalidated = this.#invalidatedModules.get(changeEvent);
    if (invalidated != null) {
      return invalidated;
    }
    // Held resolutions are no longer given out.
    this.#epoch++;
    const {addedOrRemoved, modified, hasteNames} = getObservedChanges(
      changeEvent,
      this.#hastePlugin,
    );
    const batch = this.#pending ?? this.#startBatch();
    const changes = nullthrows(batch.changes);
    addAll(changes.addedOrRemoved, addedOrRemoved);
    addAll(changes.modified, modified);
    if (hasteNames === 'all') {
      changes.hasteNames = 'all';
    } else if (changes.hasteNames !== 'all') {
      addAll(changes.hasteNames, hasteNames);
    }
    this.#invalidatedModules.set(changeEvent, batch.result);
    return batch.result;
  }

  #startBatch(): Batch {
    const batch: Batch = {
      changes: {
        addedOrRemoved: new Set(),
        modified: new Set(),
        hasteNames: new Set(),
      },
      origins: null,
      result: {
        // A batch is pending until its origins are set.
        [Symbol.iterator]: () =>
          (batch.origins ?? this.#applyPending()).values(),
      },
    };
    this.#pending = batch;
    return batch;
  }

  #applyPending(): ReadonlySet<string> {
    const batch = nullthrows(this.#pending);
    const changes = nullthrows(batch.changes);
    const origins = new Set<string>();
    for (const entry of this.#observations.getInvalidated(changes)) {
      this.#observations.delete(entry);
      entry.byPlatform.delete(entry.platformKey);
      if (typeof entry.origins === 'string') {
        origins.add(entry.origins);
      } else {
        addAll(origins, entry.origins);
      }
    }
    if (mayResolveFailures(changes)) {
      addAll(origins, this.#failedOrigins);
      this.#failedOrigins = new Set();
    }
    this.#pending = null;
    // Kept only for as long as a graph holds the result.
    batch.changes = null;
    batch.origins = origins;
    return origins;
  }
}

// Change events applied, or to be applied, together.
type Batch = {
  // Null once applied.
  changes: ?{
    readonly addedOrRemoved: Set<string>,
    readonly modified: Set<string>,
    hasteNames: Set<string> | 'all',
  },
  // The origins of the resolutions the changes invalidated and of the
  // failures they may fix. Null until applied.
  origins: ?ReadonlySet<string>,
  // Iterates `origins`, applying the changes first if they are pending.
  readonly result: Iterable<string>,
};

function addAll<T>(target: Set<T>, source: Iterable<T>): void {
  for (const item of source) {
    target.add(item);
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
