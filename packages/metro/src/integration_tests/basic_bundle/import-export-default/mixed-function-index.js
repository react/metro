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
import value, {replace} from './mixed-function';

// The named import requires ./mixed-function before the call replaces its
// exports.
replace();

export function read(): string {
  return value;
}
