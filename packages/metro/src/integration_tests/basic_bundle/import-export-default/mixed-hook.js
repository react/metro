/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

let hook: ?() => string = null;

export function setHook(newHook: () => string): void {
  hook = newHook;
}

export function callHook(): ?string {
  return hook?.();
}
