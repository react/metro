/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

export const kept = 'tree-shake-kept-marker';
export const unused = 'tree-shake-unused-marker';
export const unusedWithSideEffect = (globalThis.treeShakeSideEffect = true);

function unusedLocalFunction() {
  return 'tree-shake-unused-local-function';
}

const unusedLocal = 'tree-shake-unused-local-marker';
export {unusedLocalFunction as unusedFunction, unusedLocal as unusedAlias};
export * from './unused-module';
