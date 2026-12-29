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
  ObservedLookup,
  ResolutionObservations,
} from '../DeltaBundler/types';
import type {ChangeEvent, HastePlugin} from 'metro-file-map';

import {getPluginChanges} from 'metro-file-map';
import path from 'node:path';

// What a key observed: the lookups it made, which may be shared with other
// records, and the Haste names it looked up, as in `ResolutionObservations`.
type ObservationRecord = Readonly<{
  lookups: ReadonlyArray<ObservedLookup>,
  haste: ?ReadonlyArray<string>,
}>;

/**
 * A batch of file system changes by canonical path, grouped by what each can
 * invalidate.
 */
export type ObservedChanges = Readonly<{
  // Added or removed files and directories, and modified symlinks.
  addedOrRemoved: ReadonlySet<string>,
  // Modified files, and modified directories, i.e. the parent of every added
  // or removed entry.
  modified: ReadonlySet<string>,
  // Haste names whose lookup may have changed, or 'all' if that is unknown.
  hasteNames: ReadonlySet<string> | 'all',
}>;

const NO_HASTE_NAMES: ReadonlySet<string> = new Set();

/**
 * The changes of a file map event, grouped by what each can invalidate.
 * `hastePlugin` is the file map's, if it has one.
 */
export function getObservedChanges(
  changeEvent: ChangeEvent,
  hastePlugin: ?HastePlugin,
): ObservedChanges {
  const {changes} = changeEvent;
  const addedOrRemoved = new Set<string>();
  const modified = new Set<string>();
  const addOrRemove = (canonicalPath: string) => {
    addedOrRemoved.add(canonicalPath);
    // Adding or removing an entry modifies its directory.
    const parentIdx = canonicalPath.lastIndexOf(path.sep);
    modified.add(parentIdx === -1 ? '' : canonicalPath.slice(0, parentIdx));
  };
  for (const [canonicalPath] of changes.addedFiles) {
    addOrRemove(canonicalPath);
  }
  for (const [canonicalPath] of changes.removedFiles) {
    addOrRemove(canonicalPath);
  }
  for (const canonicalPath of changes.addedDirectories) {
    addOrRemove(canonicalPath);
  }
  for (const canonicalPath of changes.removedDirectories) {
    addOrRemove(canonicalPath);
  }
  for (const [canonicalPath, {isSymlink}] of changes.modifiedFiles) {
    modified.add(canonicalPath);
    if (isSymlink) {
      // A symlink is reported as modified when it replaces a file or changes
      // target, and a lookup of its path may then find something else.
      addedOrRemoved.add(canonicalPath);
    }
  }

  let hasteNames: ReadonlySet<string> | 'all' = NO_HASTE_NAMES;
  if (hastePlugin != null) {
    // Missing from a file map that doesn't report plugin changes, e.g. a fork,
    // in which case any Haste name may have changed.
    const pluginChanges: ?ReadonlyMap<string, unknown> =
      changeEvent.pluginChanges;
    hasteNames =
      pluginChanges == null
        ? 'all'
        : (getPluginChanges(changeEvent, hastePlugin)?.changedNames ??
          NO_HASTE_NAMES);
  }
  return {addedOrRemoved, modified, hasteNames};
}

/**
 * What each key observed, and which keys a batch of changes may invalidate. A
 * key is whatever holds a result that depends on what was observed, e.g. an
 * entry in a resolution cache. `existence` is matched by additions and
 * removals, `content` also by modifications, and `haste` by names whose lookup
 * changed.
 *
 * This implementation keeps each key's record as arrays and scans them for
 * every batch, which is simple to keep correct, not fast. The exception is a
 * batch that only modifies files whose content no key has observed, e.g. an
 * edit to a source file, which can't invalidate any.
 */
export default class ObservationIndex<K> {
  readonly #records: Map<K, ObservationRecord> = new Map();
  // Every path whose content a key has observed, mostly `package.json` files.
  // Paths are never removed: many keys share few paths, and one that no key
  // still observes costs only a scan.
  readonly #contentPaths: Set<string> = new Set();

  set(key: K, {lookups, haste}: ResolutionObservations): void {
    this.#records.set(key, {
      // A copy holds only the lookups made, without room to grow.
      lookups: lookups.slice(),
      haste: haste == null ? null : Array.from(haste),
    });
    for (const lookup of lookups) {
      if (typeof lookup !== 'string') {
        for (const canonicalPath of lookup.content) {
          this.#contentPaths.add(canonicalPath);
        }
      }
    }
  }

  delete(key: K): void {
    this.#records.delete(key);
  }

  getInvalidated(changes: ObservedChanges): Set<K> {
    const invalidated = new Set<K>();
    const {addedOrRemoved, modified, hasteNames} = changes;
    if (
      addedOrRemoved.size === 0 &&
      hasteNames !== 'all' &&
      hasteNames.size === 0 &&
      !Array.from(modified).some(canonicalPath =>
        this.#contentPaths.has(canonicalPath),
      )
    ) {
      return invalidated;
    }
    for (const [key, record] of this.#records) {
      if (recordIsInvalidated(record, changes)) {
        invalidated.add(key);
      }
    }
    return invalidated;
  }
}

function recordIsInvalidated(
  record: ObservationRecord,
  {addedOrRemoved, modified, hasteNames}: ObservedChanges,
): boolean {
  for (const lookup of record.lookups) {
    if (typeof lookup === 'string') {
      if (addedOrRemoved.has(lookup)) {
        return true;
      }
      continue;
    }
    const {existence, content} = lookup;
    for (const canonicalPath of existence) {
      if (addedOrRemoved.has(canonicalPath)) {
        return true;
      }
    }
    for (const canonicalPath of content) {
      if (addedOrRemoved.has(canonicalPath) || modified.has(canonicalPath)) {
        return true;
      }
    }
  }
  if (record.haste != null) {
    if (hasteNames === 'all') {
      return true;
    }
    for (const name of record.haste) {
      if (hasteNames.has(name)) {
        return true;
      }
    }
  }
  return false;
}
