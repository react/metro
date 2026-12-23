/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

'use strict';

// An ES module, as compiled elsewhere, that replaces its exports and runs no
// code outside itself as it loads.
function helper() {
  return 'helper';
}
((module.exports = helper),
  (module.exports.__esModule = true),
  (module.exports.default = module.exports));
