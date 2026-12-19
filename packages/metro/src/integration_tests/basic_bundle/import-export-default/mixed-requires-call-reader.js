/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

// $FlowFixMe[untyped-import] An untyped CommonJS file
import helper from './mixed-requires-call';

export function read(): string {
  return typeof helper;
}
