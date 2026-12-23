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

import type {Module, ReadOnlyGraph, SerializerOptions} from '../types';
import type {ConfigT} from 'metro-config';

import bundleToString from '../../lib/bundleToString';
import baseJSBundle from './baseJSBundle';

export default async function serializeBundle(
  entryPoint: string,
  prepend: ReadonlyArray<Module<>>,
  graph: ReadOnlyGraph<>,
  options: SerializerOptions,
  serializer: ConfigT['serializer'],
): Promise<Readonly<{code: string, map?: string}>> {
  if (!serializer.customSerializer) {
    return {
      code: bundleToString(baseJSBundle(entryPoint, prepend, graph, options))
        .code,
    };
  }

  const bundle = await serializer.customSerializer(
    entryPoint,
    prepend,
    graph,
    options,
  );
  return typeof bundle === 'string' ? {code: bundle} : bundle;
}
