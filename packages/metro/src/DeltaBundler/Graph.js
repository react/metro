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

/**
 * Portions of this code are based on the Synchronous Cycle Collection
 * algorithm described in:
 *
 * David F. Bacon and V. T. Rajan. 2001. Concurrent Cycle Collection in
 * Reference Counted Systems. In Proceedings of the 15th European Conference on
 * Object-Oriented Programming (ECOOP '01). Springer-Verlag, Berlin,
 * Heidelberg, 207–235.
 *
 * Notable differences from the algorithm in the paper:
 * 1. Our implementation uses the inverseDependencies set (which we already
 *    have to maintain) instead of a separate refcount variable. A module's
 *    reference count is equal to the size of its inverseDependencies set, plus
 *    1 if it's an entry point of the graph.
 * 2. We keep the "root buffer" (possibleCycleRoots) free of duplicates by
 *    making it a Set, instead of storing a "buffered" flag on each node.
 * 3. On top of tracking edges between nodes, we also count references between
 *    nodes and entries in the importBundleNodes set.
 */

import type {RequireContextParams} from '../ModuleGraph/worker/collectDependencies';
import type {
  Dependencies,
  Dependency,
  GraphInputOptions,
  MixedOutput,
  Module,
  ModuleData,
  Options,
  ResolvedDependency,
  TransformInputOptions,
  VirtualSource,
} from './types';

import {fileMatchesContext} from '../lib/contextModule';
import CountingSet from '../lib/CountingSet';
import {isResolvedDependency} from '../lib/isResolvedDependency';
import {buildSubgraph} from './buildSubgraph';
import invariant from 'invariant';
import nullthrows from 'nullthrows';

// TODO: Convert to a Flow enum
type NodeColor =
  // In use or free
  | 'black'

  // Possible member of cycle
  | 'gray'

  // Member of garbage cycle
  | 'white'

  // Possible root of cycle
  | 'purple'

  // Inherently acyclic node (Not currently used)
  | 'green';

export type Result<T> = {
  added: Map<string, Module<T>>,
  modified: Map<string, Module<T>>,
  deleted: Set<string>,
};

/*
 * Internal data structure that the traversal logic uses to know which of the
 * files have been modified. This allows to return the added modules before the
 * modified ones (which is useful for things like Hot Module Reloading).
 */
type Delta<T> = Readonly<{
  // `added` and `deleted` are mutually exclusive.
  // Internally, a module can be in both `touched` and (either) `added` or
  // `deleted`. Before returning the result, we'll calculate
  // modified = touched - added - deleted.
  added: Set<string>,
  touched: Set<string>,
  deleted: Set<string>,

  updatedModuleData: ReadonlyMap<string, ModuleData<T>>,
  baseModuleData: Map<string, ModuleData<T>>,
  errors: ReadonlyMap<string, Error>,
}>;

type InternalOptions<T> = Readonly<{
  lazy: boolean,
  onDependencyAdd: () => unknown,
  onDependencyAdded: () => unknown,
  resolve: Options<T>['resolve'],
  transform: Options<T>['transform'],
  shallow: boolean,
}>;

function getInternalOptions<T>({
  transform,
  resolve,
  onProgress,
  lazy,
  shallow,
}: Options<T>): InternalOptions<T> {
  let numProcessed = 0;
  let total = 0;

  return {
    lazy,
    onDependencyAdd: () => onProgress && onProgress(numProcessed, ++total),
    onDependencyAdded: () => onProgress && onProgress(++numProcessed, total),
    resolve,
    shallow,
    transform,
  };
}

// Whether the dependency doesn't hold its target in the graph: any dependency
// of a shallow graph, a weak dependency, or an async dependency of a lazy
// graph. These are counted in importBundleNodes instead.
function isUnheldDependency<T>(
  dependency: ResolvedDependency,
  options: InternalOptions<T>,
): boolean {
  const asyncType = dependency.data.data.asyncType;
  return (
    options.shallow ||
    asyncType === 'weak' ||
    (asyncType != null && options.lazy)
  );
}

export class Graph<T = MixedOutput> {
  readonly entryPoints: ReadonlySet<string>;
  readonly transformOptions: TransformInputOptions;
  readonly dependencies: Dependencies<T> = new Map();
  // The targets of dependencies that don't hold them in the graph, and the
  // modules that depend on them.
  readonly #importBundleNodes: Map<
    string,
    Readonly<{
      inverseDependencies: CountingSet<string>,
    }>,
  > = new Map();

  /// GC state for nodes in the graph (this.dependencies)
  readonly #gc: {
    readonly color: Map<string, NodeColor>,
    readonly possibleCycleRoots: Set<string>,
  } = {
    color: new Map(),
    possibleCycleRoots: new Set(),
  };

  /**
   * Sources of the modules in the graph that have no file, keyed by module
   * path.
   */
  #virtualSources: Map<string, VirtualSource> = new Map();

  constructor(options: GraphInputOptions) {
    this.entryPoints = options.entryPoints;
    this.transformOptions = options.transformOptions;
  }

  /**
   * Dependency Traversal logic for the Delta Bundler. This method calculates
   * the modules that should be included in the bundle by traversing the
   * dependency graph.
   * Instead of traversing the whole graph each time, it just calculates the
   * difference between runs by only traversing the added/removed dependencies.
   * To do so, it uses the passed graph dependencies and it mutates it.
   * The paths parameter contains the absolute paths of the root files that the
   * method should traverse. Normally, these paths should be the modified files
   * since the last traversal.
   */
  async traverseDependencies(
    paths: ReadonlyArray<string>,
    options: Options<T>,
  ): Promise<Result<T>> {
    const internalOptions = getInternalOptions(options);

    const modifiedPathsInBaseGraph = new Set(
      paths.filter(path => this.dependencies.has(path)),
    );

    // Virtual modules already in the graph whose edge now supplies different
    // content. Their identity is unchanged, so they are revisited and committed
    // like modified files.
    const changedVirtualSources = new Map<string, VirtualSource>();

    const delta = await this._buildDelta(
      modifiedPathsInBaseGraph,
      internalOptions,
      // Traverse new paths, and virtual modules with new content. Modified
      // paths in the graph are entry paths of the traversal already.
      (absolutePath, virtualSource) => {
        if (!this.dependencies.has(absolutePath)) {
          return true;
        }
        const current = this.#virtualSources.get(absolutePath);
        if (
          virtualSource?.type === 'buffer' &&
          current?.type === 'buffer' &&
          current.sha1 !== virtualSource.sha1
        ) {
          changedVirtualSources.set(absolutePath, virtualSource);
          return true;
        }
        return false;
      },
    );

    for (const path of changedVirtualSources.keys()) {
      modifiedPathsInBaseGraph.add(path);
    }

    // If we have errors we might need to roll back any changes - take
    // snapshots of all modified modules at the base state. We'll also snapshot
    // unmodified modules that become unreachable as they are released, so that
    // we have everything we need to restore the graph to base.
    let baseVirtualSources: ?Map<string, VirtualSource>;
    if (delta.errors.size > 0) {
      baseVirtualSources = new Map(this.#virtualSources);
      for (const modified of modifiedPathsInBaseGraph) {
        delta.baseModuleData.set(
          modified,
          this._moduleSnapshot(nullthrows(this.dependencies.get(modified))),
        );
      }
    }

    // Commit changes in a subtractive pass and then an additive pass - this
    // ensures that any errors encountered on the additive pass would also be
    // encountered on a fresh build (implying legitimate errors in the graph,
    // rather than an error in a module that's no longer reachable).
    this._commitRemovals(modifiedPathsInBaseGraph, delta, internalOptions);

    // Ensure we have released any unreachable modules before the additive
    // pass.
    this._collectCycles(delta, internalOptions);

    // Additive pass - any errors we encounter here should be thrown after
    // rolling back the commit.
    try {
      this._commitAdditions(modifiedPathsInBaseGraph, delta, internalOptions);
    } catch (error) {
      // Roll back to base before re-throwing.
      const rollbackDelta: Delta<T> = {
        added: delta.added,
        baseModuleData: new Map(),
        deleted: delta.deleted,
        errors: new Map(),
        touched: new Set(),
        updatedModuleData: delta.baseModuleData,
      };
      // Set every module we have a base snapshot of back to base state:
      // modified modules, and unmodified modules that were freed, which may
      // since have been partially readded. As in the commit, remove before
      // adding, so that removing an edge can't release a module whose edges
      // are being added.
      const snapshotted = [...delta.baseModuleData.keys()];
      this._commitRemovals(snapshotted, rollbackDelta, internalOptions);
      this._commitAdditions(snapshotted, rollbackDelta, internalOptions);
      // Collect cycles again after rolling back. There's no need if we're
      // not rolling back, because we have not removed any edges.
      this._collectCycles(delta, internalOptions);
      // Edges added by the failed commit may have stored new virtual sources.
      if (baseVirtualSources) {
        this.#virtualSources = baseVirtualSources;
      }

      // Cheap check to validate the rollback.
      invariant(
        rollbackDelta.added.size === 0 && rollbackDelta.deleted.size === 0,
        'attempted to roll back a graph commit but there were still changes',
      );

      // Re-throw the transform or resolution error originally seen by
      // `buildSubgraph`.
      throw error;
    }

    // The graph now holds the new content of revisited virtual modules, so
    // later traversals compare against, and re-transform with, that content.
    for (const [path, virtualSource] of changedVirtualSources) {
      if (this.dependencies.has(path)) {
        this.#virtualSources.set(path, virtualSource);
      }
    }

    const added = new Map<string, Module<T>>();
    for (const path of delta.added) {
      added.set(path, nullthrows(this.dependencies.get(path)));
    }

    const modified = new Map<string, Module<T>>();
    for (const path of modifiedPathsInBaseGraph) {
      if (
        delta.touched.has(path) &&
        !delta.deleted.has(path) &&
        !delta.added.has(path)
      ) {
        modified.set(path, nullthrows(this.dependencies.get(path)));
      }
    }

    return {
      added,
      deleted: delta.deleted,
      modified,
    };
  }

  async initialTraverseDependencies(options: Options<T>): Promise<Result<T>> {
    const internalOptions = getInternalOptions(options);

    invariant(
      this.dependencies.size === 0,
      'initialTraverseDependencies called on nonempty graph',
    );

    this.#gc.color.clear();
    this.#gc.possibleCycleRoots.clear();
    this.#importBundleNodes.clear();

    for (const path of this.entryPoints) {
      // Each entry point implicitly has a refcount of 1, so mark them all black.
      this.#gc.color.set(path, 'black');
    }

    const delta = await this._buildDelta(this.entryPoints, internalOptions);

    if (delta.errors.size > 0) {
      // If we encountered any errors during traversal, throw one of them.
      // Since errors are encountered in a non-deterministic order, even on
      // fresh builds, it's valid to arbitrarily pick the first.
      throw delta.errors.values().next().value;
    }

    for (const path of this.entryPoints) {
      // We have already thrown on userland errors in the delta, so any error
      // encountered here would be exceptional and fatal.
      this._recursivelyCommitModule(path, delta, internalOptions);
    }

    this.reorderGraph({
      shallow: options.shallow,
    });

    return {
      added: this.dependencies,
      deleted: new Set(),
      modified: new Map(),
    };
  }

  async _buildDelta(
    pathsToVisit: ReadonlySet<string>,
    options: InternalOptions<T>,
    moduleFilter?: (path: string, virtualSource: ?VirtualSource) => boolean,
  ): Promise<Delta<T>> {
    const subGraph = await buildSubgraph(pathsToVisit, this.#virtualSources, {
      resolve: options.resolve,
      shouldTraverse: (
        dependency: ResolvedDependency,
        virtualSource: ?VirtualSource,
      ) => {
        if (options.shallow) {
          return false;
        }
        if (isUnheldDependency(dependency, options)) {
          // The dependency doesn't add its target to the graph, but it may
          // resolve new content for a virtual module that is already there.
          return (
            moduleFilter != null &&
            virtualSource?.type === 'buffer' &&
            this.dependencies.has(dependency.absolutePath) &&
            moduleFilter(dependency.absolutePath, virtualSource)
          );
        }
        return (
          moduleFilter == null ||
          moduleFilter(dependency.absolutePath, virtualSource)
        );
      },
      transform: async (absolutePath, virtualSource) => {
        options.onDependencyAdd();
        const result = await options.transform(absolutePath, virtualSource);
        options.onDependencyAdded();
        return result;
      },
    });

    return {
      added: new Set(),
      baseModuleData: new Map(),
      deleted: new Set(),
      errors: subGraph.errors,
      touched: new Set(),
      updatedModuleData: subGraph.moduleData,
    };
  }

  // Process the transform results and dependency removals of the given
  // modules. This should never encounter an error.
  _commitRemovals(
    paths: Iterable<string>,
    delta: Delta<T>,
    options: InternalOptions<T>,
  ) {
    for (const path of paths) {
      // Skip a module if it has errors. Hopefully it will be removed - if not,
      // we'll throw when adding. It may also have already been released from
      // the graph - we'll readd it if necessary later.
      if (!delta.errors.has(path) && this.dependencies.has(path)) {
        this._recursivelyCommitModule(path, delta, options, {onlyRemove: true});
      }
    }
  }

  // Process the transform results and dependency additions of the given
  // modules.
  _commitAdditions(
    paths: Iterable<string>,
    delta: Delta<T>,
    options: InternalOptions<T>,
  ) {
    for (const path of paths) {
      // The module may have already been released from the graph (it may yet
      // be readded via another dependency).
      if (this.dependencies.has(path)) {
        this._recursivelyCommitModule(path, delta, options);
      }
    }
  }

  _recursivelyCommitModule(
    path: string,
    delta: Delta<T>,
    options: InternalOptions<T>,
    commitOptions: Readonly<{
      onlyRemove: boolean,
    }> = {onlyRemove: false},
  ): Module<T> {
    if (delta.errors.has(path)) {
      throw delta.errors.get(path);
    }

    const previousModule = this.dependencies.get(path);
    const currentModule: ModuleData<T> = nullthrows(
      delta.updatedModuleData.get(path) ?? delta.baseModuleData.get(path),
    );

    const previousDependencies = previousModule?.dependencies ?? new Map();
    const {
      dependencies: currentDependencies,
      virtualSources,
      ...transformResult
    } = currentModule;

    const nextModule = {
      ...(previousModule ?? {
        inverseDependencies: new CountingSet(),
        path,
      }),
      ...transformResult,
      dependencies: new Map(previousDependencies),
    };

    // Update the module information.
    this.dependencies.set(nextModule.path, nextModule);

    if (previousModule == null) {
      // If the module is not currently in the graph, it is either new or was
      // released earlier in the commit.
      if (delta.deleted.has(path)) {
        // Mark the addition by clearing a prior deletion.
        delta.deleted.delete(path);
      } else {
        // Mark the addition in the added set.
        delta.added.add(path);
      }
    }

    // Diff dependencies (1/3): remove dependencies that have changed or been removed.
    let dependenciesRemoved = false;
    // Iterate the module's own copy, because removing a dependency may release
    // this module, through a cycle, and with it the rest of its dependencies.
    // Entries removed that way are skipped by the iteration.
    for (const [key, prevDependency] of nextModule.dependencies) {
      const curDependency = currentDependencies.get(key);
      if (
        !curDependency ||
        !dependenciesEqual(prevDependency, curDependency, options)
      ) {
        dependenciesRemoved = true;
        this._removeDependency(nextModule, key, prevDependency, delta, options);
      }
    }

    // Diff dependencies (2/3): add dependencies that have changed or been added.
    let dependenciesAdded = false;
    if (!commitOptions.onlyRemove) {
      for (const [key, curDependency] of currentDependencies) {
        const prevDependency = previousDependencies.get(key);
        if (
          !prevDependency ||
          !dependenciesEqual(prevDependency, curDependency, options)
        ) {
          dependenciesAdded = true;
          this._addDependency(
            nextModule,
            key,
            curDependency,
            virtualSources.get(key),
            delta,
            options,
          );
        }
      }
    }

    // Diff dependencies (3/3): detect changes in the ordering of dependency
    // keys, which must be committed even if no other changes were made.
    const previousDependencyKeys = [...previousDependencies.keys()];
    const dependencyKeysChangedOrReordered =
      currentDependencies.size !== previousDependencies.size ||
      [...currentDependencies.keys()].some(
        (currentKey, index) => currentKey !== previousDependencyKeys[index],
      );

    if (
      previousModule != null &&
      !transformOutputMayDiffer(previousModule, nextModule) &&
      !dependenciesRemoved &&
      !dependenciesAdded &&
      !dependencyKeysChangedOrReordered
    ) {
      // We have not operated on nextModule, so restore previousModule
      // to aid diffing. Don't add this path to delta.touched.
      this.dependencies.set(previousModule.path, previousModule);
      return previousModule;
    }

    delta.touched.add(path);

    // Replace dependencies with the correctly-ordered version, matching the
    // transform output. Because this assignment does not add or remove edges,
    // it does NOT invalidate any of the garbage collection state.

    // A subtractive pass only partially commits modules, so our dependencies
    // are not generally complete yet. We'll address ordering in the next pass
    // after processing additions.
    if (commitOptions.onlyRemove) {
      return nextModule;
    }

    // Catch obvious errors with a cheap assertion.
    invariant(
      nextModule.dependencies.size === currentDependencies.size,
      'Failed to add the correct dependencies',
    );

    nextModule.dependencies = new Map(currentDependencies);

    return nextModule;
  }

  _addDependency(
    parentModule: Module<T>,
    key: string,
    dependency: Dependency,
    virtualSource: ?VirtualSource,
    delta: Delta<T>,
    options: InternalOptions<T>,
  ): void {
    if (!isResolvedDependency(dependency)) {
      // If the dependency is a missing optional dependency, it has no node of
      // its own. We just need to add it to the parent's dependency map.
    } else if (isUnheldDependency(dependency, options)) {
      // Don't add a node for the module. Instead, record it in
      // importBundleNodes.
      this._incrementImportBundleReference(dependency, parentModule);
    } else {
      // The module may already exist, in which case we just need to update some
      // bookkeeping instead of adding a new node to the graph.
      const path = dependency.absolutePath;
      let module = this.dependencies.get(path);

      if (!module) {
        try {
          module = this._recursivelyCommitModule(path, delta, options);
        } catch (error) {
          // If we couldn't add this module but it was added to the graph
          // before failing on a sub-dependency, it may be orphaned. Mark it as
          // a possible garbage root.
          const module = this.dependencies.get(path);
          if (module) {
            if (module.inverseDependencies.size > 0) {
              this._markAsPossibleCycleRoot(module);
            } else {
              this._releaseModule(module, delta, options);
            }
          }
          throw error;
        }
      }

      // We either added a new node to the graph, or we're updating an existing one.
      module.inverseDependencies.add(parentModule.path);
      this._markModuleInUse(module);

      // Only an edge that holds the module in the graph supplies its source.
      if (virtualSource) {
        this.#virtualSources.set(path, virtualSource);
      } else {
        // This dependency may have existed previously as a require.context or
        // virtual module - clean it up.
        this.#virtualSources.delete(path);
      }
    }

    // Update the parent's dependency map unless we failed to add a dependency.
    // This means the parent's dependencies can get desynced from
    // inverseDependencies and the other fields in the case of unheld edges.
    // Not an optimal representation :(
    parentModule.dependencies.set(key, dependency);
  }

  _removeDependency(
    parentModule: Module<T>,
    key: string,
    dependency: Dependency,
    delta: Delta<T>,
    options: InternalOptions<T>,
  ): void {
    parentModule.dependencies.delete(key);

    if (!isResolvedDependency(dependency)) {
      // An unresolved dependency has no node of its own.
      return;
    }

    if (isUnheldDependency(dependency, options)) {
      // As in _addDependency, the dependency is counted in importBundleNodes
      // and doesn't hold its target in the graph.
      this._decrementImportBundleReference(dependency, parentModule);
      return;
    }

    const {absolutePath} = dependency;

    const module = this.dependencies.get(absolutePath);

    if (!module) {
      return;
    }

    module.inverseDependencies.delete(parentModule.path);
    if (
      module.inverseDependencies.size > 0 ||
      this.entryPoints.has(absolutePath)
    ) {
      // The reference count has decreased, but not to zero.
      // NOTE: Each entry point implicitly has a refcount of 1.
      this._markAsPossibleCycleRoot(module);
    } else {
      // The reference count has decreased to zero.
      this._releaseModule(module, delta, options);
    }
  }

  /**
   * Collect a list of context modules which include a given file.
   */
  markModifiedContextModules(
    filePath: string,
    modifiedPaths: Set<string> | CountingSet<string>,
  ) {
    for (const [absolutePath, virtualSource] of this.#virtualSources) {
      if (
        virtualSource.type === 'requireContext' &&
        !modifiedPaths.has(absolutePath) &&
        fileMatchesContext(filePath, virtualSource.requireContext)
      ) {
        modifiedPaths.add(absolutePath);
      }
    }
  }

  /**
   * Gets the list of modules affected by the deletion of a given file. The
   * caller is expected to mark these modules as modified in the next call to
   * traverseDependencies. Note that the list may contain duplicates.
   */
  *getModifiedModulesForDeletedPath(filePath: string): Iterable<string> {
    const modifiedPaths = new Set([
      ...(this.dependencies.get(filePath)?.inverseDependencies ?? []),
      ...(this.#importBundleNodes.get(filePath)?.inverseDependencies ?? []),
    ]);
    // Paths added to the set during the iteration are visited too.
    for (const path of modifiedPaths) {
      yield path;
      // A virtual module's source comes from the resolution of its importers,
      // and may have been generated from the deleted file. Revisit them, so
      // that they can supply a new source.
      if (this.#virtualSources.get(path)?.type === 'buffer') {
        for (const importer of nullthrows(this.dependencies.get(path))
          .inverseDependencies) {
          modifiedPaths.add(importer);
        }
      }
    }
  }

  /**
   * Re-traverse the dependency graph in DFS order to reorder the modules and
   * guarantee the same order between runs. This method mutates the passed graph.
   */
  reorderGraph(options: {shallow: boolean, ...}): void {
    const orderedDependencies = new Map<string, Module<T>>();

    this.entryPoints.forEach((entryPoint: string) => {
      const mainModule = this.dependencies.get(entryPoint);

      if (!mainModule) {
        throw new ReferenceError(
          'Module not registered in graph: ' + entryPoint,
        );
      }

      this._reorderDependencies(mainModule, orderedDependencies, options);
    });
    this.dependencies.clear();
    for (const [key, dep] of orderedDependencies) {
      this.dependencies.set(key, dep);
    }
  }

  _reorderDependencies(
    module: Module<T>,
    orderedDependencies: Map<string, Module<T>>,
    options: {shallow: boolean, ...},
  ): void {
    if (module.path) {
      if (orderedDependencies.has(module.path)) {
        return;
      }

      orderedDependencies.set(module.path, module);
    }

    module.dependencies.forEach(dependency => {
      const path = dependency.absolutePath;
      if (path == null) {
        // If the dependency is not a missing optional dependency, it has no children to reorder.
        return;
      }
      const childModule = this.dependencies.get(path);

      if (!childModule) {
        if (dependency.data.data.asyncType != null || options.shallow) {
          return;
        } else {
          throw new ReferenceError('Module not registered in graph: ' + path);
        }
      }

      this._reorderDependencies(childModule, orderedDependencies, options);
    });
  }

  /** Garbage collection functions */

  // Add an entry to importBundleNodes (or record an inverse dependency of an existing one)
  _incrementImportBundleReference(
    dependency: ResolvedDependency,
    parentModule: Module<T>,
  ) {
    const {absolutePath} = dependency;
    const importBundleNode = this.#importBundleNodes.get(absolutePath) ?? {
      inverseDependencies: new CountingSet(),
    };
    importBundleNode.inverseDependencies.add(parentModule.path);
    this.#importBundleNodes.set(absolutePath, importBundleNode);
  }

  // Decrease the reference count of an entry in importBundleNodes (and delete it if necessary)
  _decrementImportBundleReference(
    dependency: ResolvedDependency,
    parentModule: Module<T>,
  ) {
    const {absolutePath} = dependency;

    const importBundleNode = nullthrows(
      this.#importBundleNodes.get(absolutePath),
    );
    invariant(
      importBundleNode.inverseDependencies.has(parentModule.path),
      'lazy: import bundle inverse references',
    );
    importBundleNode.inverseDependencies.delete(parentModule.path);
    if (importBundleNode.inverseDependencies.size === 0) {
      this.#importBundleNodes.delete(absolutePath);
    }
  }

  // Mark a module as in use (ref count >= 1)
  _markModuleInUse(module: Module<T>) {
    this.#gc.color.set(module.path, 'black');
  }

  // Iterate "children" of the given module - i.e. non-weak / async
  // dependencies having a corresponding inverse dependency.
  *_children(
    module: Module<T>,
    options: InternalOptions<T>,
  ): IteratorObject<Module<T>, void> {
    for (const dependency of module.dependencies.values()) {
      if (
        !isResolvedDependency(dependency) ||
        isUnheldDependency(dependency, options)
      ) {
        continue;
      }
      yield nullthrows(this.dependencies.get(dependency.absolutePath));
    }
  }

  _moduleSnapshot(module: Module<T>): ModuleData<T> {
    const {dependencies, getSource, output, unstable_transformResultKey} =
      module;

    const virtualSources: Map<string, VirtualSource> = new Map();
    for (const [key, dependency] of dependencies) {
      if (!isResolvedDependency(dependency)) {
        continue;
      }
      const virtualSource = this.#virtualSources.get(dependency.absolutePath);
      if (virtualSource != null) {
        virtualSources.set(key, virtualSource);
      }
    }
    return {
      dependencies: new Map(dependencies),
      getSource,
      output,
      virtualSources,
      unstable_transformResultKey,
    };
  }

  // Before freeing a module, take a snapshot of the data we might need to
  // reintroduce it to the graph later in this commit, or to roll back.
  _snapshotBeforeFree(module: Module<T>, delta: Delta<T>) {
    if (
      !delta.updatedModuleData.has(module.path) &&
      !delta.baseModuleData.has(module.path)
    ) {
      // As it is not already present in updatedModuleData we can infer the
      // module has not been modified, so the transform output and dependencies
      // we copy here are current.
      delta.baseModuleData.set(module.path, this._moduleSnapshot(module));
    }
  }

  // Delete an unreachable module (and its outbound edges) from the graph
  // immediately.
  // Called when the reference count of a module has reached 0.
  _releaseModule(
    module: Module<T>,
    delta: Delta<T>,
    options: InternalOptions<T>,
  ) {
    this._snapshotBeforeFree(module, delta);

    for (const [key, dependency] of module.dependencies) {
      if (!isResolvedDependency(dependency)) {
        // If the dependency is not a missing optional dependency, it has no children to remove.
        continue;
      }
      this._removeDependency(module, key, dependency, delta, options);
    }
    this.#gc.color.set(module.path, 'black');
    this._freeModule(module, delta);
  }

  // Delete an unreachable module from the graph.
  _freeModule(module: Module<T>, delta: Delta<T>) {
    if (delta.added.has(module.path)) {
      // Mark the deletion by clearing a prior addition.
      delta.added.delete(module.path);
    } else {
      // Mark the deletion in the deleted set.
      delta.deleted.add(module.path);
    }

    // This module is not used anywhere else! We can clear it from the bundle.
    // Clean up all the state associated with this module in order to correctly
    // re-add it if we encounter it again.
    this.dependencies.delete(module.path);
    this.#gc.possibleCycleRoots.delete(module.path);
    this.#gc.color.delete(module.path);
    this.#virtualSources.delete(module.path);
  }

  // Mark a module as a possible cycle root
  _markAsPossibleCycleRoot(module: Module<T>) {
    if (this.#gc.color.get(module.path) !== 'purple') {
      this.#gc.color.set(module.path, 'purple');
      this.#gc.possibleCycleRoots.add(module.path);
    }
  }

  // Collect any unreachable cycles in the graph.
  _collectCycles(delta: Delta<T>, options: InternalOptions<T>) {
    // Mark recursively from roots (trial deletion)
    for (const path of this.#gc.possibleCycleRoots) {
      const module = nullthrows(this.dependencies.get(path));
      const color = nullthrows(this.#gc.color.get(path));
      if (color === 'purple') {
        this._markGray(module, options);
      } else {
        this.#gc.possibleCycleRoots.delete(path);
        if (
          color === 'black' &&
          module.inverseDependencies.size === 0 &&
          !this.entryPoints.has(path)
        ) {
          this._snapshotBeforeFree(module, delta);
          this._freeModule(module, delta);
        }
      }
    }
    // Scan recursively from roots (undo unsuccessful trial deletions)
    for (const path of this.#gc.possibleCycleRoots) {
      const module = nullthrows(this.dependencies.get(path));
      this._scan(module, options);
    }
    // Collect recursively from roots (free unreachable cycles)
    const unreachableModules: Array<Module<T>> = [];
    for (const path of this.#gc.possibleCycleRoots) {
      this.#gc.possibleCycleRoots.delete(path);
      const module = nullthrows(this.dependencies.get(path));
      this._collectWhite(module, unreachableModules, options);
    }
    // Snapshot every unreachable module before freeing any of them, because a
    // snapshot includes the virtual sources of the module's dependencies,
    // which are freed with them.
    for (const module of unreachableModules) {
      this._snapshotBeforeFree(module, delta);
    }
    for (const module of unreachableModules) {
      // The mark phase removed the edges to this module's children. Remove
      // the rest, so that its unheld edges give back their references.
      for (const [key, dependency] of module.dependencies) {
        if (
          isResolvedDependency(dependency) &&
          isUnheldDependency(dependency, options)
        ) {
          this._removeDependency(module, key, dependency, delta, options);
        }
      }
      this._freeModule(module, delta);
    }
  }

  _markGray(module: Module<T>, options: InternalOptions<T>) {
    const color = nullthrows(this.#gc.color.get(module.path));
    if (color !== 'gray') {
      this.#gc.color.set(module.path, 'gray');
      for (const childModule of this._children(module, options)) {
        // The inverse dependency will be restored during the scan phase if this module remains live.
        childModule.inverseDependencies.delete(module.path);
        this._markGray(childModule, options);
      }
    }
  }

  _scan(module: Module<T>, options: InternalOptions<T>) {
    const color = nullthrows(this.#gc.color.get(module.path));
    if (color === 'gray') {
      if (
        module.inverseDependencies.size > 0 ||
        this.entryPoints.has(module.path)
      ) {
        this._scanBlack(module, options);
      } else {
        this.#gc.color.set(module.path, 'white');
        for (const childModule of this._children(module, options)) {
          this._scan(childModule, options);
        }
      }
    }
  }

  _scanBlack(module: Module<T>, options: InternalOptions<T>) {
    this.#gc.color.set(module.path, 'black');
    for (const childModule of this._children(module, options)) {
      // The inverse dependency must have been deleted during the mark phase.
      childModule.inverseDependencies.add(module.path);
      const childColor = nullthrows(this.#gc.color.get(childModule.path));
      if (childColor !== 'black') {
        this._scanBlack(childModule, options);
      }
    }
  }

  // Find the unreachable modules from the given module, for the caller to free.
  _collectWhite(
    module: Module<T>,
    unreachableModules: Array<Module<T>>,
    options: InternalOptions<T>,
  ) {
    const color = nullthrows(this.#gc.color.get(module.path));
    if (color === 'white' && !this.#gc.possibleCycleRoots.has(module.path)) {
      this.#gc.color.set(module.path, 'black');
      for (const childModule of this._children(module, options)) {
        this._collectWhite(childModule, unreachableModules, options);
      }
      unreachableModules.push(module);
    }
  }

  /** End of garbage collection functions */
}

function dependenciesEqual(
  a: Dependency,
  b: Dependency,
  options: Readonly<{lazy: boolean, ...}>,
): boolean {
  const aType = a.data.data.asyncType;
  const bType = b.data.data.asyncType;
  return (
    a === b ||
    (a.absolutePath === b.absolutePath &&
      // The edges must agree on whether they hold their target in the graph.
      (options.lazy
        ? aType === bType
        : (aType === 'weak') === (bType === 'weak')) &&
      contextParamsEqual(a.data.data.contextParams, b.data.data.contextParams))
  );
}

function contextParamsEqual(
  a: ?RequireContextParams,
  b: ?RequireContextParams,
): boolean {
  return (
    a === b ||
    (a == null && b == null) ||
    (a != null &&
      b != null &&
      a.recursive === b.recursive &&
      a.filter.pattern === b.filter.pattern &&
      a.filter.flags === b.filter.flags &&
      a.mode === b.mode)
  );
}

function transformOutputMayDiffer<T>(a: Module<T>, b: Module<T>): boolean {
  return (
    a.unstable_transformResultKey == null ||
    a.unstable_transformResultKey !== b.unstable_transformResultKey
  );
}
