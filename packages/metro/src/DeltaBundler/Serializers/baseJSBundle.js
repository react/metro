/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

import type {
  MixedOutput,
  Module,
  ReadOnlyGraph,
  SerializerOptions,
} from '../types';
import type {Bundle} from 'metro-runtime/src/modules/types';

import getAppendScripts from '../../lib/getAppendScripts';
import hasLiveBindings from '../../lib/hasLiveBindings';
import {getJsOutput, isJsModule} from './helpers/js';
import processModules from './helpers/processModules';

export default function baseJSBundle(
  entryPoint: string,
  preModules: ReadonlyArray<Module<>>,
  graph: ReadOnlyGraph<>,
  options: SerializerOptions,
): Bundle {
  for (const module of graph.dependencies.values()) {
    options.createModuleId(module.path);
  }

  const processModulesOptions = {
    filter: options.processModuleFilter,
    createModuleId: options.createModuleId,
    dev: options.dev,
    includeAsyncPaths: options.includeAsyncPaths,
    platform: graph.transformOptions.platform,
    projectRoot: options.projectRoot,
    serverRoot: options.serverRoot,
    sourceUrl: options.sourceUrl,
    dependencyMapReservedName: options.dependencyMapReservedName,
    unstable_inlineDependencyMap: options.unstable_inlineDependencyMap,
    unstable_liveBindings: hasLiveBindings(
      graph.transformOptions.customTransformOptions,
    ),
    unstable_isKnownESModule: (absolutePath: string) => {
      const dependency = graph.dependencies.get(absolutePath);
      if (dependency == null || !isJsModule(dependency)) {
        return false;
      }
      const {data} = getJsOutput(dependency);
      return (
        data.isESModule === true &&
        data.unstable_mayReplaceRequiredExports !== true
      );
    },
    unstable_getAsyncDependencyPath: options.unstable_getAsyncDependencyPath,
  };

  // Do not prepend polyfills or the require runtime when only modules are requested
  if (options.modulesOnly) {
    preModules = [];
  }

  const preCode = processModules(preModules, processModulesOptions)
    .map(([_, code]) => code)
    .join('\n');

  const modules = [...graph.dependencies.values()].sort(
    (a: Module<MixedOutput>, b: Module<MixedOutput>) =>
      options.createModuleId(a.path) - options.createModuleId(b.path),
  );

  const postCode = processModules(
    getAppendScripts(entryPoint, [...preModules, ...modules], {
      asyncRequireModulePath: options.asyncRequireModulePath,
      createModuleId: options.createModuleId,
      excludeSource: options.excludeSource,
      getRunModuleStatement: options.getRunModuleStatement,
      globalPrefix: options.globalPrefix,
      inlineSourceMap: options.inlineSourceMap,
      processModuleFilter: options.processModuleFilter,
      runBeforeMainModule: options.runBeforeMainModule,
      runModule: options.runModule,
      shouldAddToIgnoreList: options.shouldAddToIgnoreList,
      sourceMapUrl: options.sourceMapUrl,
      sourceUrl: options.sourceUrl,
      getSourceUrl: options.getSourceUrl,
    }),
    processModulesOptions,
  )
    .map(([_, code]) => code)
    .join('\n');

  return {
    pre: preCode,
    post: postCode,
    modules: processModules(
      [...graph.dependencies.values()],
      processModulesOptions,
    ).map(([module, code]) => [options.createModuleId(module.path), code]),
  };
}
