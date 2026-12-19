/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

'use strict';

// An ES module, as compiled elsewhere, that replaces its exports after a
// module that imports it has run.
Object.defineProperty(exports, '__esModule', {value: true});
exports.early = 'early';
require('./mixed-reader');
module.exports = {default: 'replaced'};
Object.defineProperty(module.exports, '__esModule', {value: true});
