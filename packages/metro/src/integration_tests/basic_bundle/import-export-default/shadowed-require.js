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

import esm from './esm';

// With inline requires, this reads the default import where a parameter has
// the name of the module's `require`.
export function shadowed(require: unknown): string {
  return esm;
}

export function unshadowed(): string {
  return esm;
}
