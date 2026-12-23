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

export default function canonicalize(key: string, value: unknown): unknown {
  // JSON.stringify writes every RegExp as `{}`, e.g. a `keep_fnames` pattern
  // in `minifierConfig`, so a changed pattern would not change a cache key.
  if (value instanceof RegExp) {
    return value.toString();
  }

  if (
    // eslint-disable-next-line lint/strictly-null
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    return value;
  }

  const keys = Object.keys(value).sort();
  const length = keys.length;
  const object: {[key: string]: unknown} = {};

  for (let i = 0; i < length; i++) {
    object[keys[i]] = value[keys[i]];
  }

  return object;
}
