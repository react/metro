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

import hasLiveBindings from '../hasLiveBindings';

test.each([
  [{unstable_liveBindings: true}, true],
  [{unstable_liveBindings: 'true'}, true],
  [{unstable_liveBindings: false}, false],
  [{unstable_liveBindings: 'false'}, false],
  [{}, false],
  [undefined, false],
])('hasLiveBindings(%p) is %p', (customTransformOptions, expected) => {
  expect(hasLiveBindings(customTransformOptions)).toBe(expected);
});
