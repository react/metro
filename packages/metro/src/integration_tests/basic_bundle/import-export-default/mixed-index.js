/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

// A namespace import, so that ./mixed is first loaded by a helper and not by a
// `require`, whose result Hermes caches again once the module has loaded.
// $FlowFixMe[untyped-import] An untyped CommonJS file
import * as mixed from './mixed';
import {read, seenEarly} from './mixed-reader';

export const keys: Array<string> = Object.keys(mixed);

export function readAll(): Array<string> {
  return [seenEarly, read()];
}
