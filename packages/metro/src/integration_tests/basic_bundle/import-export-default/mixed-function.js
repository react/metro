/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

'use strict';

// An ES module, as compiled elsewhere, with a function that replaces its
// exports when it is called.
exports.__esModule = true;
exports.default = 'first';
exports.replace = function () {
  ((module.exports = {default: 'second'}), (module.exports.__esModule = true));
};
