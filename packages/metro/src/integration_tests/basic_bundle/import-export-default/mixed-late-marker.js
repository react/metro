/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

'use strict';

// An ES module, as compiled elsewhere, that replaces its exports and then,
// before it marks them, calls a module that calls back into one that imports
// it.
function helper() {
  return 'helper';
}
module.exports = helper;
// eslint-disable-next-line lint/sort-imports
module.exports.seen = require('./mixed-hook').callHook();
module.exports.__esModule = true;
module.exports.default = helper;
