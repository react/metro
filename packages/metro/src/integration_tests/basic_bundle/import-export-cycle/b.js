/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @flow strict
 */

'use strict';

// Evaluated while a.js is still being evaluated.
import D, {A} from './a';

export function readA(): Array<string> {
  return [A, D];
}
