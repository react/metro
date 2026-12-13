/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 * @oncall react_native
 */

import type {BabelTransformerArgs} from 'metro-babel-transformer';

import {parseSync, transformFromAstSync} from '@babel/core';

/**
 * A Babel transformer that parses with `createImportExpressions` when the
 * `createImportExpressions` custom transform option is set, and otherwise
 * applies only the plugins Metro passes.
 */
export function transform({
  filename,
  options,
  plugins,
  src,
}: BabelTransformerArgs): ReturnType<typeof transformFromAstSync> {
  const createImportExpressions =
    options.customTransformOptions?.createImportExpressions === true;
  const ast = parseSync(src, {
    babelrc: false,
    configFile: false,
    filename,
    parserOpts: {createImportExpressions},
    sourceType: 'module',
  });
  return transformFromAstSync(ast, src, {
    ast: true,
    babelrc: false,
    cloneInputAst: false,
    code: false,
    configFile: false,
    filename,
    plugins,
    sourceType: 'module',
  });
}
