/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

// Through a re-export, so that ./mixed-requires-call is not first loaded by a
// `require` (see ./mixed-index.js).
import {call} from './mixed-requires-call-barrel';
import {setHook} from './mixed-hook';
import {read} from './mixed-requires-call-reader';

// Reads the default import of ./mixed-requires-call while it is loading.
setHook(read);

export function readAll(): Array<string> {
  return [call(), read()];
}
