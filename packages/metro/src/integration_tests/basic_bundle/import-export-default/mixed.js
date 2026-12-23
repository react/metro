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
// calls a module that calls back into one that imports it.
Object.defineProperty(exports, '__esModule', {value: true});
exports.early = 'early';
// eslint-disable-next-line lint/sort-imports
const seen = require('./mixed-hook').callHook();
module.exports = {default: 'replaced', seen};
Object.defineProperty(module.exports, '__esModule', {value: true});
