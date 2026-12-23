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
  cacheStores: [],
  reporter: undefined,
  maxWorkers: 2,
  resolver: {
    sourceExts: [...defaultConfig.resolver.sourceExts, 'tsx'],
    hasteImplModulePath: 'test',
  },
  transformerPath: '',
});
