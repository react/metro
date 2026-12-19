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
import {isResolvedDependency} from '../../lib/isResolvedDependency';
import {getJsOutput, isJsModule} from './helpers/js';
import processModules from './helpers/processModules';

/**
 * Returns whether a module can reach itself through its dependencies, of any
 * kind, so that it may be required while it is still loading.
 */
function isOnImportCycle(graph: ReadOnlyGraph<>, path: string): boolean {
  const seen = new Set<string>();
  // Grows as the loop finds modules to visit.
  const queue = [path];
  for (const next of queue) {
    const module = graph.dependencies.get(next);
    if (module == null) {
      continue;
    }
    for (const dependency of module.dependencies.values()) {
      if (!isResolvedDependency(dependency)) {
        continue;
      }
      if (dependency.absolutePath === path) {
        return true;
      }
      if (!seen.has(dependency.absolutePath)) {
        seen.add(dependency.absolutePath);
        queue.push(dependency.absolutePath);
      }
    }
  }
  return false;
}

export default function baseJSBundle(
  entryPoint: string,
  preModules: ReadonlyArray<Module<>>,
  graph: ReadOnlyGraph<>,
  options: SerializerOptions,
): Bundle {
  for (const module of graph.dependencies.values()) {
    options.createModuleId(module.path);
  }

  // Whether each ES module that reassigns its exports may be required before
  // it has done so.
  const mayBeRequiredWhileLoading = new Map<string, boolean>();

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
    unstable_isKnownESModule: (absolutePath: string) => {
      const dependency = graph.dependencies.get(absolutePath);
      if (dependency == null || !isJsModule(dependency)) {
        return false;
      }
      const {data} = getJsOutput(dependency);
      if (data.isESModule !== true) {
        return false;
      }
      if (data.unstable_reassignsModuleExports !== true) {
        return true;
      }
      // Hermes caches the first result of a `require`, which is the exports
      // that this module goes on to replace if the module is still loading.
      // That takes a module that it depends on requiring it in turn.
      let onCycle = mayBeRequiredWhileLoading.get(absolutePath);
      if (onCycle == null) {
        onCycle = isOnImportCycle(graph, absolutePath);
        mayBeRequiredWhileLoading.set(absolutePath, onCycle);
      }
      return !onCycle;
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
