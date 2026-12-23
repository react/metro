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
import {isResolvedDependency} from '../../lib/isResolvedDependency';
import {getJsOutput, isJsModule} from './helpers/js';
import processModules from './helpers/processModules';

/**
 * Returns whether loading a module runs nothing but the top level of that
 * module and of the modules that it depends on, however indirectly, and none
 * of those depends on it. No other module then requires the module while it
 * is loading, under the assumption that `unstable_loadRunsOnlyRequires`
 * makes.
 *
 * Stops at the first module that may run other code, which for most modules
 * is the first.
 */
function loadsWithoutBeingRequired(
  graph: ReadOnlyGraph<>,
  path: string,
): boolean {
  const seen = new Set<string>();
  // Grows as the loop finds modules to visit.
  const queue = [path];
  for (const next of queue) {
    const module = graph.dependencies.get(next);
    if (
      module == null ||
      !isJsModule(module) ||
      getJsOutput(module).data.unstable_loadRunsOnlyRequires !== true
    ) {
      return false;
    }
    for (const dependency of module.dependencies.values()) {
      if (!isResolvedDependency(dependency)) {
        continue;
      }
      if (dependency.absolutePath === path) {
        return false;
      }
      if (!seen.has(dependency.absolutePath)) {
        seen.add(dependency.absolutePath);
        queue.push(dependency.absolutePath);
      }
    }
  }
  return true;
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

  // For each ES module that may only replace exports that were required
  // during its requires: whether it loads without being required.
  const replacesExportsBeforeRequired = new Map<string, boolean>();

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
      if (data.isESModule !== true) {
        return false;
      }
      if (data.unstable_mayReplaceRequiredExports !== 'during-its-requires') {
        return data.unstable_mayReplaceRequiredExports == null;
      }
      let replacesExportsFirst =
        replacesExportsBeforeRequired.get(absolutePath);
      if (replacesExportsFirst == null) {
        replacesExportsFirst = loadsWithoutBeingRequired(graph, absolutePath);
        replacesExportsBeforeRequired.set(absolutePath, replacesExportsFirst);
      }
      return replacesExportsFirst;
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
