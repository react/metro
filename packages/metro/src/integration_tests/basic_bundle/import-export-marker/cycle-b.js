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

// Evaluated while cycle-a.js is still being evaluated, before it has run
// anything but its imports.
import A, * as a from './cycle-a';

export const whileLoading: {[key: string]: unknown} = {
  defaultExport: typeof a.default,
  isMarked: Object.getOwnPropertyDescriptor(a, '__esModule')?.value === true,
};

export function readDefault(): string {
  return A;
}
