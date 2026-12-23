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

import type {Module} from '../../types';
import type {Options as WrapModuleOptions} from './js';

import {isJsModule, wrapModule} from './js';

export default function processModules(
  modules: ReadonlyArray<Module<>>,
  {
    filter = () => true,
    ...wrapModuleOptions
  }: Readonly<{
    ...WrapModuleOptions,
    filter?: (module: Module<>) => boolean,
    ...
  }>,
): ReadonlyArray<[Module<>, string]> {
  return [...modules]
    .filter(isJsModule)
    .filter(filter)
    .map((module: Module<>) => [module, wrapModule(module, wrapModuleOptions)]);
}
