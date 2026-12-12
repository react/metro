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

'use strict';

import type {
  ImportBinding,
  ReexportBinding,
} from '../ModuleGraph/worker/collectDependencies';
import type {Module, ReadOnlyGraph, ResolvedDependency} from './types';

import {isResolvedDependency} from '../lib/isResolvedDependency';

export type UsedExports =
  {type: 'all'} | {type: 'named', names: Set<string>} | {type: 'none'};

export type UsedExportsMap = Map<string, UsedExports>;
export type ReexportDemandMap = Map<
  string,
  {[sourceLiteral: string]: ReadonlyArray<string>},
>;

const EMPTY_EXPORT_NAMES: ReadonlySet<string> = new Set<string>();

// Iterative Tarjan traversal: long import chains must not exhaust the stack.
// Include CommonJS edges too, since require() can re-enter an ESM factory.
export function getCyclicModules(graph: ReadOnlyGraph<>): Set<string> {
  const cyclic = new Set<string>();
  const indices = new Map<string, number>();
  const active = new Set<string>();
  const componentStack: Array<string> = [];
  function enter(module: Module<>) {
    const index = indices.size;
    indices.set(module.path, index);
    active.add(module.path);
    componentStack.push(module.path);
    return {module, index, low: index, edges: module.dependencies.values()};
  }

  for (const root of graph.dependencies.values()) {
    if (indices.has(root.path)) {
      continue;
    }
    const stack = [enter(root)];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const edge = frame.edges.next();
      if (edge.done !== true) {
        if (!isResolvedDependency(edge.value)) {
          continue;
        }
        const target = edge.value.absolutePath;
        const index = indices.get(target);
        if (index == null) {
          const child = graph.dependencies.get(target);
          if (child != null) {
            stack.push(enter(child));
          }
        } else if (active.has(target)) {
          frame.low = Math.min(frame.low, index);
          if (target === frame.module.path) {
            cyclic.add(target);
          }
        }
        continue;
      }
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent != null) {
        parent.low = Math.min(parent.low, frame.low);
      }
      if (frame.low === frame.index) {
        const rootPath = frame.module.path;
        while (componentStack[componentStack.length - 1] !== rootPath) {
          const member = componentStack.pop();
          if (member == null) {
            throw new Error('Missing module in import cycle');
          }
          active.delete(member);
          cyclic.add(member);
          cyclic.add(rootPath);
        }
        componentStack.pop();
        active.delete(rootPath);
      }
    }
  }
  return cyclic;
}

/**
 * Compute the set of used exports per module and the set of modules that can
 * be safely eliminated from the bundle.
 *
 * Uses a two-level fixpoint:
 *  - Inner: monotone propagation of used-export demands over the live set.
 *  - Outer: shrinks the live set by eliminating provably dead modules, then
 *    repeats until stable.
 *
 * Terminates because the live set only shrinks and is finite.
 */
export function analyzeAndEliminate(
  graph: ReadOnlyGraph<>,
  hasSideEffectsFn: (modulePath: string) => boolean,
): {usedExports: UsedExportsMap, eliminable: Set<string>} {
  const liveModules: Set<string> = new Set(graph.dependencies.keys());
  const allEliminable: Set<string> = new Set();
  const providers: ProviderCache = new Map();
  let result: ?{usedExports: UsedExportsMap, eliminable: Set<string>} = null;

  while (result == null) {
    const usedExports = computeUsedExports(graph, liveModules, providers);
    const newlyEliminable = findEliminable(
      graph,
      usedExports,
      liveModules,
      hasSideEffectsFn,
    );

    if (newlyEliminable.size === 0) {
      result = {usedExports, eliminable: allEliminable};
      break;
    }

    for (const modulePath of newlyEliminable) {
      liveModules.delete(modulePath);
      allEliminable.add(modulePath);
    }
  }

  if (result == null) {
    throw new Error('Expected analyzeAndEliminate result');
  }

  return result;
}

/**
 * Build the eliminated static ESM source map for a single module.
 *
 * Maps source literal strings (as they appear in `export { x } from 'HERE'`)
 * to `true` if every resolved target for that literal was eliminated.
 *
 * Keyed by `dep.data.name` (the AST source literal) because that is what
 * `stripUnusedExports` sees in `path.node.source.value`.
 */
export function getEliminatedReexportSources(
  module: Module<>,
  eliminable: Set<string>,
): {[sourceLiteral: string]: true} {
  const seenNames: Map<string, {allEliminated: boolean}> = new Map();

  for (const [, dep] of module.dependencies) {
    if (
      !dep.data.data.reexportBindings?.length &&
      !dep.data.data.importBindings?.length
    ) {
      continue;
    }
    const name = dep.data.name;
    const isEliminated =
      isResolvedDependency(dep) && eliminable.has(dep.absolutePath);
    const existing = seenNames.get(name);
    if (existing != null) {
      existing.allEliminated = existing.allEliminated && isEliminated;
    } else {
      seenNames.set(name, {allEliminated: isEliminated});
    }
  }

  return Object.fromEntries(
    [...seenNames]
      .filter(([, info]) => info.allEliminated)
      .map(([name]) => [name, true]),
  );
}

export function computeReexportDemand(
  graph: ReadOnlyGraph<>,
  usedExports: UsedExportsMap,
): ReexportDemandMap {
  const demandByModule: ReexportDemandMap = new Map();
  const providers: ProviderCache = new Map();

  for (const [modulePath, moduleUsed] of usedExports) {
    if (moduleUsed.type !== 'named') {
      continue;
    }
    const module = graph.dependencies.get(modulePath);
    if (module == null) {
      continue;
    }

    const demand = getStarDemand(graph, module, moduleUsed.names, providers);
    if (demand != null && demand.size > 0) {
      demandByModule.set(
        modulePath,
        Object.fromEntries(
          [...demand].map(([source, names]) => [source, [...names].sort()]),
        ),
      );
    }
  }

  return demandByModule;
}

type ProviderCache = Map<string, boolean | null>;

function getStarDemand(
  graph: ReadOnlyGraph<>,
  module: Module<>,
  names: ReadonlySet<string>,
  cache: ProviderCache,
): Map<string, Set<string>> | null {
  const moduleSyntax = module.moduleSyntax;
  if (moduleSyntax?.isESModule !== true) {
    return null;
  }
  const starSources = [];
  const explicitlyExportedNames = new Set(moduleSyntax.directExportNames);
  for (const binding of moduleSyntax.exports) {
    if (binding.type === 'reExportAll') {
      starSources.push(binding.source);
    } else if (
      binding.type === 'reExportNamed' ||
      binding.type === 'reExportNamespace'
    ) {
      explicitlyExportedNames.add(binding.as);
    }
  }
  if (starSources.length === 0) {
    return null;
  }

  const sources = getStarDependencies(module);
  const demand = new Map<string, Set<string>>();
  for (const name of names) {
    if (name === 'default' || explicitlyExportedNames.has(name)) {
      continue;
    }
    const source = findUnambiguousStarProvider(
      graph,
      sources,
      starSources,
      name,
      cache,
    );
    if (source == null) {
      return null;
    }
    const existing = demand.get(source);
    if (existing != null) {
      existing.add(name);
    } else {
      demand.set(source, new Set([name]));
    }
  }
  return demand;
}

function findUnambiguousStarProvider(
  graph: ReadOnlyGraph<>,
  sources: ReadonlyMap<string, ResolvedDependency>,
  starSources: ReadonlyArray<string>,
  exportName: string,
  cache: ProviderCache,
): ?string {
  const providers: Array<string> = [];
  for (const sourceLiteral of starSources) {
    const dep = sources.get(sourceLiteral);
    const provides =
      dep == null
        ? null
        : canModuleProvideName(graph, dep.absolutePath, exportName, cache);
    if (provides == null) {
      return null;
    }
    if (provides) {
      providers.push(sourceLiteral);
      if (providers.length > 1) {
        return null;
      }
    }
  }
  return providers.length === 1 ? providers[0] : null;
}

function getStarDependencies(
  module: Module<>,
): Map<string, ResolvedDependency> {
  const sources = new Map<string, ResolvedDependency>();
  for (const dep of module.dependencies.values()) {
    if (
      isResolvedDependency(dep) &&
      dep.data.data.reexportBindings?.some(b => b.type === 'reExportAll')
    ) {
      sources.set(dep.data.name, dep);
    }
  }
  return sources;
}

function computeUsedExports(
  graph: ReadOnlyGraph<>,
  liveModules: Set<string>,
  cache: ProviderCache,
): UsedExportsMap {
  const usedExports: UsedExportsMap = new Map();

  for (const modulePath of liveModules) {
    usedExports.set(
      modulePath,
      graph.entryPoints.has(modulePath) ? {type: 'all'} : {type: 'none'},
    );
  }

  let changed = true;
  while (changed) {
    changed = false;

    for (const modulePath of liveModules) {
      const module = graph.dependencies.get(modulePath);
      if (module == null) {
        continue;
      }
      const moduleUsed = usedExports.get(modulePath);
      const starDemand =
        moduleUsed?.type === 'named'
          ? getStarDemand(graph, module, moduleUsed.names, cache)
          : null;

      for (const [, dependency] of module.dependencies) {
        if (!isResolvedDependency(dependency)) {
          continue;
        }
        const depPath = dependency.absolutePath;
        if (!liveModules.has(depPath)) {
          continue;
        }

        const depImportBindings = dependency.data.data.importBindings;
        const depReexportBindings = dependency.data.data.reexportBindings;

        if (depImportBindings == null && depReexportBindings == null) {
          if (!dependency.data.data.isESMImport) {
            const depModule = graph.dependencies.get(depPath);
            if (depModule?.moduleSyntax?.isESModule === true) {
              if (usedExports.get(depPath)?.type !== 'all') {
                usedExports.set(depPath, {type: 'all'});
                changed = true;
              }
            }
          } else {
            if (usedExports.get(depPath)?.type !== 'all') {
              usedExports.set(depPath, {type: 'all'});
              changed = true;
            }
          }
          continue;
        }

        const currentUsed: UsedExports = usedExports.get(depPath) ?? {
          type: 'none',
        };
        if (currentUsed.type === 'all') {
          continue;
        }

        let newUsed: UsedExports = currentUsed;

        if (depImportBindings != null) {
          newUsed = propagateImportBindings(
            newUsed,
            depImportBindings,
            moduleUsed,
          );
        }

        if (
          depReexportBindings != null &&
          moduleUsed != null &&
          moduleUsed.type !== 'none'
        ) {
          newUsed = propagateReexportBindings(
            newUsed,
            depReexportBindings,
            moduleUsed,
            starDemand == null
              ? null
              : (starDemand.get(dependency.data.name) ?? EMPTY_EXPORT_NAMES),
          );
        }

        if (newUsed.type === 'all' || !usedExportsEqual(currentUsed, newUsed)) {
          usedExports.set(depPath, newUsed);
          changed = true;
        }
      }
    }
  }

  return usedExports;
}

function findEliminable(
  graph: ReadOnlyGraph<>,
  usedExports: UsedExportsMap,
  liveModules: Set<string>,
  hasSideEffectsFn: (modulePath: string) => boolean,
): Set<string> {
  const eliminable: Set<string> = new Set();

  for (const modulePath of liveModules) {
    const module = graph.dependencies.get(modulePath);
    if (module == null) {
      continue;
    }

    if (module.moduleSyntax?.isESModule !== true) {
      continue;
    }

    if (graph.entryPoints.has(modulePath)) {
      continue;
    }

    const used = usedExports.get(modulePath);
    if (used == null || used.type !== 'none') {
      continue;
    }

    if (hasSideEffectsFn(modulePath)) {
      continue;
    }

    let hasSideEffectImport = false;
    for (const consumerPath of module.inverseDependencies) {
      if (!liveModules.has(consumerPath)) {
        continue;
      }
      const consumer = graph.dependencies.get(consumerPath);
      if (consumer == null) {
        continue;
      }
      for (const [, dep] of consumer.dependencies) {
        if (
          isResolvedDependency(dep) &&
          dep.absolutePath === modulePath &&
          dep.data.data.importBindings?.some(b => b.type === 'sideEffectOnly')
        ) {
          hasSideEffectImport = true;
          break;
        }
      }
      if (hasSideEffectImport) {
        break;
      }
    }
    if (hasSideEffectImport) {
      continue;
    }

    eliminable.add(modulePath);
  }

  return eliminable;
}

function propagateImportBindings(
  current: UsedExports,
  bindings: ReadonlyArray<ImportBinding>,
  importerUsed: ?UsedExports,
): UsedExports {
  let result = current;
  for (const binding of bindings) {
    if (
      (binding.type === 'named' || binding.type === 'default') &&
      binding.onlyUsedBy != null &&
      importerUsed?.type !== 'all'
    ) {
      const names = importerUsed?.type === 'named' ? importerUsed.names : null;
      if (!binding.onlyUsedBy.some(name => names?.has(name))) {
        continue;
      }
    }
    switch (binding.type) {
      case 'namespace':
        // import * as ns from 'x' → all exports used (Invariant #2)
        return {type: 'all'};
      case 'default':
        result = addUsedName(result, 'default');
        break;
      case 'named':
        result = addUsedName(result, binding.name);
        break;
      case 'unused':
      case 'sideEffectOnly':
        // import 'x' — don't mark any export names, retention handled elsewhere
        break;
      default:
        throw new Error('Unknown import binding type');
    }
  }
  return result;
}

function propagateReexportBindings(
  current: UsedExports,
  bindings: ReadonlyArray<ReexportBinding>,
  importerUsed: UsedExports,
  starDemand: ?ReadonlySet<string>,
): UsedExports {
  let result = current;
  for (const binding of bindings) {
    switch (binding.type) {
      case 'reExportAll':
        if (importerUsed.type === 'all') {
          return {type: 'all'};
        }
        if (importerUsed.type === 'named') {
          for (const name of starDemand ?? importerUsed.names) {
            result = addUsedName(result, name);
          }
        }
        break;

      case 'reExportNamespace':
        // export * as ns from 'x' — if 'ns' used → all of x is used
        if (importerUsed.type === 'all') {
          return {type: 'all'};
        }
        if (
          importerUsed.type === 'named' &&
          importerUsed.names.has(binding.as)
        ) {
          return {type: 'all'};
        }
        break;

      case 'reExportNamed':
        // export { foo } from 'x', export { foo as bar } from 'x', etc.
        // Uniform handling: if 'as' is used from importer, 'name' is used from dep
        if (importerUsed.type === 'all') {
          result = addUsedName(result, binding.name);
        } else if (
          importerUsed.type === 'named' &&
          importerUsed.names.has(binding.as)
        ) {
          result = addUsedName(result, binding.name);
        }
        break;

      default:
        throw new Error('Unknown re-export binding type');
    }
  }
  return result;
}

// ── Utility helpers ───────────────────────────────────────────────────────────

function addUsedName(current: UsedExports, name: string): UsedExports {
  if (current.type === 'all') {
    return current;
  }
  if (current.type === 'none') {
    return {type: 'named', names: new Set([name])};
  }
  if (current.names.has(name)) {
    return current;
  }
  const newNames = new Set(current.names);
  newNames.add(name);
  return {type: 'named', names: newNames};
}

function usedExportsEqual(a: UsedExports, b: UsedExports): boolean {
  if (a.type !== b.type) {
    return false;
  }
  if (a.type === 'named' && b.type === 'named') {
    if (a.names.size !== b.names.size) {
      return false;
    }
    for (const name of a.names) {
      if (!b.names.has(name)) {
        return false;
      }
    }
  }
  return true;
}

function canModuleProvideName(
  graph: ReadOnlyGraph<>,
  modulePath: string,
  exportName: string,
  cache: ProviderCache,
): boolean | null {
  const key = `${modulePath}\0${exportName}`;
  if (cache.has(key)) {
    return cache.get(key) ?? null;
  }
  // A back edge makes attribution uncertain, just like an unknown provider.
  cache.set(key, null);
  const result = resolveProvider(graph, modulePath, exportName, cache);
  cache.set(key, result);
  return result;
}

function resolveProvider(
  graph: ReadOnlyGraph<>,
  modulePath: string,
  exportName: string,
  cache: ProviderCache,
): boolean | null {
  const module = graph.dependencies.get(modulePath);
  const moduleSyntax = module?.moduleSyntax;
  if (
    module == null ||
    moduleSyntax == null ||
    moduleSyntax.isESModule !== true
  ) {
    return null;
  }

  if (moduleSyntax.directExportNames.includes(exportName)) {
    return true;
  }
  for (const binding of moduleSyntax.exports) {
    if (binding.type === 'reExportNamed' && binding.as === exportName) {
      return true;
    }
    if (binding.type === 'reExportNamespace' && binding.as === exportName) {
      return true;
    }
  }

  const starSources = moduleSyntax.exports
    .filter(binding => binding.type === 'reExportAll')
    .map(binding => binding.source);
  if (starSources.length === 0) {
    return false;
  }
  const sources = getStarDependencies(module);
  const providers: Array<string> = [];
  for (const sourceLiteral of starSources) {
    const dep = sources.get(sourceLiteral);
    const provides =
      dep == null
        ? null
        : canModuleProvideName(graph, dep.absolutePath, exportName, cache);
    if (provides == null) {
      return null;
    }
    if (provides) {
      providers.push(sourceLiteral);
      if (providers.length > 1) {
        return null;
      }
    }
  }

  return providers.length === 1;
}
