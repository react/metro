/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @check-jsdoc
 * @flow
 * @format
 * @oncall react_native
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

const plugins = [
  'flow-parser/babel-plugin',
  'babel-plugin-transform-flow-enums',
  '@babel/plugin-transform-flow-strip-types',
  '@babel/plugin-transform-modules-commonjs',
  '@babel/plugin-transform-react-jsx',
];

/** @type {Array<string>} */
const presets = [];

/** @type {(api: any) => import('@babel/core').BabelCoreOptions} */
function getConfig(api) {
  api.cache.never();

  return {
    babelrc: false,
    browserslistConfigFile: false,
    presets: presets.map(preset => require.resolve(preset)),
    plugins: plugins.map(plugin => require.resolve(plugin)),
  };
}

/** @type {() => string} */
getConfig.getCacheKey = () => {
  const dependencies = [...plugins, ...presets].map(dependency =>
    require.resolve(`${dependency}/package.json`),
  );

  const hash = crypto.createHash('md5');
  dependencies.forEach(dependency =>
    hash.update('\0', 'utf8').update(fs.readFileSync(dependency)),
  );
  return hash.digest('hex');
};

module.exports = getConfig;
