/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import type {RequireContext} from '../lib/contextModule';
import type {
  Dependency,
  ModuleData,
  ResolvedDependency,
  ResolveFn,
  TransformFn,
  TransformResultDependency,
  VirtualSource,
} from './types';

import {deriveAbsolutePathFromContext} from '../lib/contextModule';
import {isResolvedDependency} from '../lib/isResolvedDependency';
import {getModuleSourcePath} from '../lib/modulePath';
import path from 'node:path';

type Parameters<T> = Readonly<{
  resolve: ResolveFn,
  transform: TransformFn<T>,
  shouldTraverse: (
    dependency: ResolvedDependency,
    virtualSource: ?VirtualSource,
  ) => boolean,
}>;

// The source hash seen for each virtual module, to catch edges that disagree.
type VirtualSourceHashes = Map<string, {sha1: string, parentPath: string}>;

function resolveDependencies(
  parentPath: string,
  dependencies: ReadonlyArray<TransformResultDependency>,
  resolve: ResolveFn,
  virtualSourceHashes: VirtualSourceHashes,
): {
  dependencies: Map<string, Dependency>,
  virtualSources: Map<string, VirtualSource>,
} {
  const maybeResolvedDeps = new Map<string, Dependency>();
  const virtualSources = new Map<string, VirtualSource>();

  for (const dep of dependencies) {
    let maybeResolvedDep: Dependency;
    const key = dep.data.key;

    // `require.context`
    const {contextParams} = dep.data;
    if (contextParams) {
      // Ensure the filepath has uniqueness applied to ensure multiple `require.context`
      // statements can be used to target the same file with different properties.
      const from = path.join(parentPath, '..', dep.name);
      const absolutePath = deriveAbsolutePathFromContext(from, contextParams);

      const resolvedContext: RequireContext = {
        filter: new RegExp(
          contextParams.filter.pattern,
          contextParams.filter.flags,
        ),
        from,
        mode: contextParams.mode,
        recursive: contextParams.recursive,
      };

      virtualSources.set(key, {
        type: 'requireContext',
        requireContext: resolvedContext,
      });

      maybeResolvedDep = {
        absolutePath,
        data: dep,
      };
    } else {
      let resolution;
      try {
        resolution = resolve(parentPath, dep);
      } catch (error) {
        // Ignore unavailable optional dependencies. They are guarded
        // with a try-catch block and will be handled during runtime.
        if (dep.data.isOptional !== true) {
          throw error;
        }
      }
      if (resolution == null) {
        maybeResolvedDep = {data: dep};
      } else {
        if (resolution.type === 'virtualModule') {
          const {filePath, source, sha1} = resolution;
          const previous = virtualSourceHashes.get(filePath);
          if (previous != null && previous.sha1 !== sha1) {
            throw new Error(
              `Virtual module '${filePath}' was resolved with different ` +
                `contents from '${previous.parentPath}' and '${parentPath}'. ` +
                'A resolver must produce the same source for the same ' +
                'virtual path.',
            );
          }
          virtualSourceHashes.set(filePath, {sha1, parentPath});
          // The source travels with the edge that produced it, so it lives
          // exactly as long as the module is reachable.
          virtualSources.set(key, {type: 'buffer', source, sha1});
        }
        maybeResolvedDep = {absolutePath: resolution.filePath, data: dep};
      }
    }

    if (maybeResolvedDeps.has(key)) {
      throw new Error(
        `resolveDependencies: Found duplicate dependency key '${key}' in ${parentPath}`,
      );
    }
    maybeResolvedDeps.set(key, maybeResolvedDep);
  }

  return {
    dependencies: maybeResolvedDeps,
    virtualSources,
  };
}

export async function buildSubgraph<T>(
  entryPaths: ReadonlySet<string>,
  virtualSources: ReadonlyMap<string, ?VirtualSource>,
  {resolve, transform, shouldTraverse}: Parameters<T>,
): Promise<{
  moduleData: Map<string, ModuleData<T>>,
  errors: Map<string, Error>,
}> {
  const moduleData: Map<string, ModuleData<T>> = new Map();
  const errors: Map<string, Error> = new Map();
  const visitedPaths: Set<string> = new Set();
  // The SHA-1 of the source each virtual module was last visited with.
  const visitedSha1s: Map<string, string> = new Map();
  const virtualSourceHashes: VirtualSourceHashes = new Map();

  // Whether a virtual module's path was last visited with another source than
  // the given one. Edges agree with each other, and entry paths are visited
  // first, with the sources the graph held, so the given source is an edge's
  // and it supersedes the one visited.
  function differsFromVisitedSource(
    absolutePath: string,
    virtualSource: ?VirtualSource,
  ): boolean {
    return (
      virtualSource?.type === 'buffer' &&
      visitedSha1s.get(absolutePath) !== virtualSource.sha1
    );
  }

  async function visit(
    absolutePath: string,
    virtualSource: ?VirtualSource,
  ): Promise<void> {
    if (visitedPaths.has(absolutePath)) {
      if (!differsFromVisitedSource(absolutePath, virtualSource)) {
        return;
      }
      // Discard what the superseded visit has recorded. The modules it
      // discovered stay visited, because their results don't depend on how
      // they were reached.
      moduleData.delete(absolutePath);
      errors.delete(absolutePath);
    }
    visitedPaths.add(absolutePath);
    if (virtualSource?.type === 'buffer') {
      visitedSha1s.set(absolutePath, virtualSource.sha1);
    }
    // A virtual module, i.e. one with a buffer source, is transformed as, and
    // resolves its dependencies from, its virtual path.
    const sourcePath =
      virtualSource?.type === 'buffer'
        ? getModuleSourcePath(absolutePath)
        : absolutePath;
    const transformResult = await transform(sourcePath, virtualSource);

    if (differsFromVisitedSource(absolutePath, virtualSource)) {
      // Superseded while the transform was in flight.
      return;
    }

    // Get the absolute path of all sub-dependencies (some of them could have been
    // moved but maintain the same relative path).
    const resolutionResult = resolveDependencies(
      sourcePath,
      transformResult.dependencies,
      resolve,
      virtualSourceHashes,
    );

    moduleData.set(absolutePath, {
      ...transformResult,
      ...resolutionResult,
    });

    const visitPromises: Array<Promise<void>> = [];
    for (const dependency of resolutionResult.dependencies.values()) {
      if (!isResolvedDependency(dependency)) {
        continue;
      }
      const dependencyVirtualSource = resolutionResult.virtualSources.get(
        dependency.data.data.key,
      );
      if (
        shouldTraverse(dependency, dependencyVirtualSource) &&
        (!visitedPaths.has(dependency.absolutePath) ||
          differsFromVisitedSource(
            dependency.absolutePath,
            dependencyVirtualSource,
          ))
      ) {
        visitPromises.push(
          visitAndCollectErrors(
            dependency.absolutePath,
            dependencyVirtualSource,
          ),
        );
      }
    }
    await Promise.all(visitPromises);
  }

  function visitAndCollectErrors(
    absolutePath: string,
    virtualSource: ?VirtualSource,
  ): Promise<void> {
    return visit(absolutePath, virtualSource).catch(error => {
      // An error from a superseded visit is not an error in the module.
      if (!differsFromVisitedSource(absolutePath, virtualSource)) {
        errors.set(absolutePath, error);
      }
    });
  }

  await Promise.all(
    [...entryPaths].map(absolutePath =>
      visitAndCollectErrors(absolutePath, virtualSources.get(absolutePath)),
    ),
  );

  return {errors, moduleData};
}
