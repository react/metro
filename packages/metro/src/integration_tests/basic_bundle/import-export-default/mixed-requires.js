/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

'use strict';

// An ES module, as compiled elsewhere, that replaces its exports after it
// requires a module that runs no other code as it loads. Inline requires
// leave a `require` that is a statement where it is.
require('./mixed-early');

function helper() {
  return 'helper';
}
((module.exports = helper),
  (module.exports.__esModule = true),
  (module.exports.default = module.exports));
