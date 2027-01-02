/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

const {parseSync, transformFromAstSync} = require('@babel/core');
const defaultTransformer = require('@react-native/metro-babel-transformer');

// The default transformer's parser doesn't support `import defer` yet.
module.exports.transform = args => {
  const {filename, plugins, src} = args;
  if (!src.includes('import defer * as')) {
    return defaultTransformer.transform(args);
  }
  const options = {babelrc: false, configFile: false, filename};
  const ast = parseSync(src, {
    ...options,
    parserOpts: {plugins: ['deferredImportEvaluation']},
    sourceType: 'module',
  });
  return transformFromAstSync(ast, src, {
    ...options,
    ast: true,
    cloneInputAst: false,
    code: false,
    plugins,
  });
};
