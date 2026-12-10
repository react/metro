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

import type {Module} from '../types';
import type {
  FBSourceFunctionMap,
  MetroSourceMapSegmentTuple,
  MixedSourceMap,
  VlqMap,
} from 'metro-source-map';

import {getJsOutput, isJsModule} from './helpers/js';

export type ExplodedSourceMap = ReadonlyArray<{
  readonly map: Array<MetroSourceMapSegmentTuple> | VlqMap,
  readonly firstLine1Based: number,
  readonly functionMap: ?FBSourceFunctionMap,
  readonly path: string,
}>;

export function getExplodedSourceMap(
  modules: ReadonlyArray<Module<>>,
  options: {
    readonly processModuleFilter: (module: Module<>) => boolean,
  },
): ExplodedSourceMap {
  const modulesToProcess = modules
    .filter(isJsModule)
    .filter(options.processModuleFilter);

  const result = [];
  let firstLine1Based = 1;

  for (const module of modulesToProcess) {
    const {path} = module;
    const {lineCount, functionMap, map} = getJsOutput(module).data;
    result.push({firstLine1Based, functionMap, path, map});
    firstLine1Based += lineCount;
  }
  return result;
}

// Reads a bundle's source map back into an `ExplodedSourceMap`, if it is an
// index map shaped like Metro's own (`sourceMapString`): one section per
// module, starting at column 0, with at most one source each.
export function getExplodedSourceMapFromIndexMap(
  serializedMap: string,
): ?ExplodedSourceMap {
  const map: MixedSourceMap = JSON.parse(serializedMap);
  if (map.mappings != null) {
    return null;
  }
  const result = [];
  for (const {map: sectionMap, offset} of map.sections) {
    if (
      sectionMap.mappings == null ||
      offset.column !== 0 ||
      sectionMap.sources.length > 1
    ) {
      return null;
    }
    result.push({
      firstLine1Based: offset.line + 1,
      functionMap: sectionMap.x_facebook_sources?.[0]?.[0],
      map: {mappings: sectionMap.mappings, names: sectionMap.names},
      path: sectionMap.sources[0] ?? '',
    });
  }
  return result;
}
