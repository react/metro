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

const {mergeConfig} = require('../loadConfig');

/** @type {(previous: import('../types').ConfigT) => import('../types').InputConfigT} */
const secondConfig = previous => ({
  resolver: {
    sourceExts: ['before', ...previous.resolver.sourceExts],
  },
});

/** @type {(previous: import('../types').ConfigT) => import('../types').InputConfigT} */
const thirdConfig = previous => ({
  resolver: {
    sourceExts: [...previous.resolver.sourceExts, 'after'],
  },
});

/** @type {(metroDefaults: import('../types').ConfigT) => import('../types').ConfigT} */
module.exports = metroDefaults =>
  mergeConfig(metroDefaults, secondConfig, thirdConfig);
