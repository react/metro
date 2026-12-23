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

// Evaluated while cycle-a.js is still being evaluated.
import A from './cycle-a';

export function readA(): string {
  return A;
}
