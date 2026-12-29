/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @flow
 * @oncall react_native
 */

// $FlowFixMe[missing-this-annot] Returns whatever `this` the caller passes.
export function getThis(): unknown {
  // $FlowFixMe[object-this-reference]
  return this;
}
