/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @check-jsdoc
 * @flow strict-local
 * @format
 */

/** @type {import('../types').InputConfigT} */
const config = {
  cacheStores: ({FileStore}) => {
    return [new FileStore({root: __dirname})];
  },
};

module.exports = config;
