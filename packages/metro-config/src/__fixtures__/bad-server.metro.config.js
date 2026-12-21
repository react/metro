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

/** @type {(defaultConfig: import('../types').ConfigT) => import('../types').InputConfigT} */
module.exports = defaultConfig => ({
  server: {
    // $FlowExpectedError[incompatible-type] testing bad config
    useGlobalHotkey: 'test',
  },
});
