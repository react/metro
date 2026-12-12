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
  LookupObservations,
  ObservedLookup,
  ResolutionObservations,
} from '../../DeltaBundler/types';

type Entry<T> = Readonly<{
  result: T,
  observed: ObservedLookup,
}>;

const EMPTY: ReadonlyArray<string> = [];

function toObservedLookup({
  existence,
  content,
}: LookupObservations): ObservedLookup {
  if (existence.size === 1 && content.size === 0) {
    for (const canonicalPath of existence) {
      return canonicalPath;
    }
  }
  return {
    existence: existence.size === 0 ? EMPTY : Array.from(existence),
    content: content.size === 0 ? EMPTY : Array.from(content),
  };
}

/**
 * Remembers the answer to `lookup` for each path, for the life of the returned
 * function. The caller must discard it when anything `lookup` reads may have
 * changed.
 *
 * Given a resolution's observations, a path is looked up once while recording
 * what it observes, and every call with the path adds that to the resolution's
 * observations, as one `ObservedLookup` shared by every resolution that makes
 * the lookup. So a resolution given a remembered answer records what it records
 * looking the path up itself. A lookup that throws isn't remembered, but what
 * it observed until then is added all the same. A call without observations,
 * as every call is with incremental resolution off, is passed straight to
 * `lookup`: it is neither remembered nor answered from the memo.
 *
 * `lookup` must be synchronous, and may only add to what it is given.
 */
export default function memoizeObserved<T>(
  lookup: (path: string, observations: ?LookupObservations) => T,
): (path: string, observations?: ?ResolutionObservations) => T {
  const memo = new Map<string, Entry<T>>();
  return (path, observations) => {
    if (observations == null) {
      return lookup(path, null);
    }
    let entry = memo.get(path);
    if (entry == null) {
      const recording = {
        existence: new Set<string>(),
        content: new Set<string>(),
      };
      let result;
      try {
        result = lookup(path, recording);
      } catch (error) {
        observations.lookups.push(toObservedLookup(recording));
        throw error;
      }
      entry = {result, observed: toObservedLookup(recording)};
      memo.set(path, entry);
    }
    observations.lookups.push(entry.observed);
    return entry.result;
  };
}
