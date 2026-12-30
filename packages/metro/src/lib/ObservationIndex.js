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
  // Added or modified symlinks. One may replace a real directory beneath which
  // a path was recorded as missing, and that path is then not named by the
  // change.
  symlinks: ReadonlySet<string>,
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
  const symlinks = new Set<string>();
  const addOrRemove = (canonicalPath: string) => {
    addedOrRemoved.add(canonicalPath);
    // Adding or removing an entry modifies its directory.
    const parentIdx = canonicalPath.lastIndexOf(path.sep);
    modified.add(parentIdx === -1 ? '' : canonicalPath.slice(0, parentIdx));
  };
  for (const [canonicalPath, {isSymlink}] of changes.addedFiles) {
    addOrRemove(canonicalPath);
    if (isSymlink) {
      symlinks.add(canonicalPath);
    }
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
      symlinks.add(canonicalPath);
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
  return {addedOrRemoved, modified, symlinks, hasteNames};
}

/**
 * What each key observed, and which keys a batch of changes may invalidate. A
 * key is whatever holds a result that depends on what was observed, e.g. an
 * entry in a resolution cache. `existence` is matched by additions and
 * removals, and by symlinks above it, `content` also by modifications, and
 * `haste` by names whose lookup changed.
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
    const isBeneathSymlink =
      changes.symlinks.size > 0 ? createIsBeneathAny(changes.symlinks) : null;
    for (const [key, record] of this.#records) {
      if (recordIsInvalidated(record, changes, isBeneathSymlink)) {
        invalidated.add(key);
      }
    }
    return invalidated;
  }
}

function recordIsInvalidated(
  record: ObservationRecord,
  {addedOrRemoved, modified, hasteNames}: ObservedChanges,
  isBeneathSymlink: ?(canonicalPath: string) => boolean,
): boolean {
  for (const lookup of record.lookups) {
    if (typeof lookup === 'string') {
      if (isExistenceInvalidated(lookup, addedOrRemoved, isBeneathSymlink)) {
        return true;
      }
      continue;
    }
    const {existence, content} = lookup;
    for (const canonicalPath of existence) {
      if (
        isExistenceInvalidated(canonicalPath, addedOrRemoved, isBeneathSymlink)
      ) {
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

function isExistenceInvalidated(
  canonicalPath: string,
  addedOrRemoved: ReadonlySet<string>,
  isBeneathSymlink: ?(canonicalPath: string) => boolean,
): boolean {
  return (
    addedOrRemoved.has(canonicalPath) ||
    (isBeneathSymlink != null && isBeneathSymlink(canonicalPath))
  );
}

/**
 * Creates a test of whether a path is beneath any of `dirPaths`, which takes
 * time bounded by the path's depth, however many `dirPaths` there are.
 */
function createIsBeneathAny(
  dirPaths: ReadonlySet<string>,
): (canonicalPath: string) => boolean {
  // Only a separator at one of these positions can follow one of `dirPaths`.
  const lengths = new Set<number>();
  for (const dirPath of dirPaths) {
    lengths.add(dirPath.length);
  }
  const minLength = Math.min(...lengths);
  const maxLength = Math.max(...lengths);
  return canonicalPath => {
    for (
      let idx = canonicalPath.indexOf(path.sep, minLength);
      idx !== -1 && idx <= maxLength;
      idx = canonicalPath.indexOf(path.sep, idx + 1)
    ) {
      if (lengths.has(idx) && dirPaths.has(canonicalPath.slice(0, idx))) {
        return true;
      }
    }
    return false;
  };
}
