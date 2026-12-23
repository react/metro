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

import {getThis} from './getThis';

const {getThis: getThisCommonJS} = require('./getThis');

module.exports = {
  commonJS: getThisCommonJS() == null,
  esm: getThis() == null,
};
