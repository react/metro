/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 * @oncall react_native
 */

import type {CustomTransformOptions} from 'metro-transform-worker';

/**
 * Whether a bundle's custom transform options turn on live bindings, as a
 * boolean through the API or as the string 'true' in a bundle URL.
 */
export default function hasLiveBindings(
  customTransformOptions: ?CustomTransformOptions,
): boolean {
  const value = customTransformOptions?.unstable_liveBindings;
  return value === true || value === 'true';
}
