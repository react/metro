/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import type {RequireContextParams} from '../../ModuleGraph/worker/collectDependencies';
import type {
  BundlerResolution,
  ResolvedDependency,
  TransformResultDependency,
  VirtualSource,
} from '../types';

import {deriveVirtualModulePath} from '../../lib/modulePath';
import {buildSubgraph} from '../buildSubgraph';
import {createPathNormalizer} from './test-utils';
import nullthrows from 'nullthrows';

const p = createPathNormalizer();

const makeTransformDep = (
  name: string,
  asyncType: null | 'weak' | 'async' = null,
  isESMImport: boolean = false,
  contextParams?: RequireContextParams,
): TransformResultDependency => ({
  name,
  data: {
    key: 'key-' + name + (isESMImport ? '-import' : ''),
    asyncType,
    isESMImport,
    locs: [],
    contextParams,
  },
});

class BadTransformError extends Error {}
class DoesNotExistError extends Error {}

describe('GraphTraversal', () => {
  let transformDeps: Map<string, ReadonlyArray<TransformResultDependency>>;

  let params;

  beforeEach(() => {
    transformDeps = new Map([
      [p('/bundle'), [makeTransformDep('foo')]],
      [p('/foo'), [makeTransformDep('bar'), makeTransformDep('baz')]],
      [p('/bar'), []],
      [p('/baz'), [makeTransformDep('qux', 'weak')]],
      [
        p('/entryWithContext'),
        [
          makeTransformDep('virtual', null, false, {
            filter: {
              pattern: 'contextMatch.*',
              flags: 'i',
            },
            mode: 'sync',
            recursive: true,
          }),
        ],
      ],
      [
        p('/virtual?ctx=af3bf59b8564d441084c02bdf04c4d662d74d3bd'),
        [makeTransformDep('contextMatch')],
      ],
      [p('/contextMatch'), []],
    ]);
    params = {
      resolve: jest.fn((from, dependency) => {
        if (dependency.name === 'does-not-exist') {
          throw new DoesNotExistError();
        }
        return {
          filePath: p(`/${dependency.name}`),
          type: 'sourceFile' as const,
        };
      }),
      transformFn: jest.fn(async (path, requireContext) => {
        if (path === p('/bad')) {
          throw new BadTransformError();
        }
        return {
          dependencies: nullthrows(transformDeps.get(path), path),
          output: [],
          getSource: () => Buffer.from('// source'),
        };
      }),
      shouldTraverse: jest.fn(
        (dependency: ResolvedDependency, virtualSource: ?VirtualSource) =>
          dependency.data.data.asyncType !== 'weak',
      ),
    };
  });

  test('traverses all nodes out from /bundle, except a weak dependency', async () => {
    const {moduleData} = await buildSubgraph(
      new Set([p('/bundle')]),
      new Map(),
      params,
    );
    expect([...moduleData.keys()]).toEqual([
      p('/bundle'),
      p('/foo'),
      p('/bar'),
      p('/baz'),
    ]);
    expect(moduleData.get(p('/bundle'))).toEqual({
      dependencies: new Map([
        [
          'key-foo',
          {
            absolutePath: p('/foo'),
            data: makeTransformDep('foo'),
          },
        ],
      ]),
      getSource: expect.any(Function),
      output: [],
      virtualSources: new Map(),
    });
  });

  test('resolves context and traverses context matches', async () => {
    const {moduleData} = await buildSubgraph(
      new Set([p('/entryWithContext')]),
      new Map(),
      params,
    );
    expect(params.transformFn).toHaveBeenCalledWith(
      p('/entryWithContext'),
      undefined,
    );
    const expectedResolvedContext = {
      filter: /contextMatch.*/i,
      from: p('/virtual'),
      mode: 'sync',
      recursive: true,
    };
    expect(params.transformFn).toHaveBeenCalledWith(
      p('/virtual?ctx=af3bf59b8564d441084c02bdf04c4d662d74d3bd'),
      {type: 'requireContext', requireContext: expectedResolvedContext},
    );
    expect(params.transformFn).toHaveBeenCalledWith(
      p('/contextMatch'),
      undefined,
    );
    expect(params.transformFn).toHaveBeenCalledWith(
      p('/entryWithContext'),
      undefined,
    );
    expect(moduleData).toEqual(
      new Map([
        [
          p('/entryWithContext'),
          {
            dependencies: new Map([
              [
                'key-virtual',
                {
                  absolutePath: p(
                    '/virtual?ctx=af3bf59b8564d441084c02bdf04c4d662d74d3bd',
                  ),
                  data: nullthrows(
                    transformDeps.get(p('/entryWithContext')),
                  )[0],
                },
              ],
            ]),
            virtualSources: new Map([
              [
                'key-virtual',
                {
                  type: 'requireContext',
                  requireContext: expectedResolvedContext,
                },
              ],
            ]),
            output: [],
            getSource: expect.any(Function),
          },
        ],
        [
          p('/contextMatch'),
          {
            dependencies: new Map(),
            virtualSources: new Map(),
            output: [],
            getSource: expect.any(Function),
          },
        ],
        [
          p('/virtual?ctx=af3bf59b8564d441084c02bdf04c4d662d74d3bd'),
          {
            dependencies: new Map([
              [
                'key-contextMatch',
                {
                  absolutePath: p('/contextMatch'),
                  data: nullthrows(
                    transformDeps.get(
                      p(
                        '/virtual?ctx=af3bf59b8564d441084c02bdf04c4d662d74d3bd',
                      ),
                    ),
                  )[0],
                },
              ],
            ]),
            virtualSources: new Map(),
            output: [],
            getSource: expect.any(Function),
          },
        ],
      ]),
    );
  });

  test('transforms a virtual module as its virtual path and resolves its dependencies from there', async () => {
    const virtualPath = p('/virtual.ts');
    const source = Buffer.from('export default 1;');
    const sha1 = 'b'.repeat(40);
    const modulePath = deriveVirtualModulePath(virtualPath);
    transformDeps.set(virtualPath, [makeTransformDep('foo')]);
    const resolveFromVirtual = jest.fn(
      (from: string, dep: TransformResultDependency): BundlerResolution => ({
        type: 'sourceFile',
        filePath: p('/foo'),
      }),
    );
    const localParams = {
      ...params,
      resolve: (
        from: string,
        dep: TransformResultDependency,
      ): BundlerResolution =>
        from === p('/bundle')
          ? {
              type: 'virtualModule',
              filePath: modulePath,
              source,
              sha1,
            }
          : resolveFromVirtual(from, dep),
    };

    const {moduleData} = await buildSubgraph(
      new Set([p('/bundle')]),
      new Map(),
      localParams,
    );

    // The graph node is the virtual path in the virtual module namespace.
    expect(moduleData.has(modulePath)).toBe(true);
    // The transformer and the resolver see the virtual path itself, so that
    // extension checks and relative resolution behave as for a file there.
    expect(params.transformFn).toHaveBeenCalledWith(virtualPath, {
      type: 'buffer',
      source,
      sha1,
    });
    expect(resolveFromVirtual).toHaveBeenCalledWith(
      virtualPath,
      expect.anything(),
    );
  });

  describe('a virtual module entry whose importer is also visited', () => {
    const virtualPath = p('/virtual.js');
    const modulePath = deriveVirtualModulePath(virtualPath);
    const stored = {
      type: 'buffer' as const,
      source: Buffer.from('stored'),
      sha1: 'a'.repeat(40),
    };
    const resolved = {
      type: 'buffer' as const,
      source: Buffer.from('resolved'),
      sha1: 'b'.repeat(40),
    };
    // The dependencies each source of the virtual module transforms to, by
    // source hash.
    let virtualDeps: Map<string, ReadonlyArray<TransformResultDependency>>;
    // Runs before the transform of the virtual module source with the given
    // hash settles.
    let beforeVirtualTransformSettles: Map<string, () => Promise<void>>;
    let localParams;

    beforeEach(() => {
      virtualDeps = new Map([
        [stored.sha1, [makeTransformDep('bar')]],
        [resolved.sha1, [makeTransformDep('baz')]],
      ]);
      beforeVirtualTransformSettles = new Map();
      transformDeps.set(p('/bundle'), [makeTransformDep('virtual')]);
      localParams = {
        ...params,
        resolve: (
          from: string,
          dep: TransformResultDependency,
        ): BundlerResolution =>
          dep.name === 'virtual'
            ? {
                type: 'virtualModule',
                filePath: modulePath,
                source: resolved.source,
                sha1: resolved.sha1,
              }
            : params.resolve(from, dep),
        transformFn: jest.fn(async (path: string, source: ?VirtualSource) => {
          if (path !== virtualPath || source?.type !== 'buffer') {
            return params.transformFn(path, source);
          }
          await beforeVirtualTransformSettles.get(source.sha1)?.();
          return {
            dependencies: nullthrows(virtualDeps.get(source.sha1)),
            output: [],
            getSource: () => source.source,
          };
        }),
      };
    });

    const build = (
      entryPaths: ReadonlyArray<string>,
      storedSource: VirtualSource = stored,
    ) =>
      buildSubgraph(
        new Set(entryPaths),
        new Map([[modulePath, storedSource]]),
        localParams,
      );

    const expectResolvedSource = ({
      moduleData,
      errors,
    }: Awaited<ReturnType<typeof build>>) => {
      expect([...errors]).toEqual([]);
      const virtualModule = nullthrows(moduleData.get(modulePath));
      expect(virtualModule.getSource().toString()).toBe('resolved');
      expect([...virtualModule.dependencies.keys()]).toEqual(['key-baz']);
    };

    test.each([[[p('/bundle'), modulePath]], [[modulePath, p('/bundle')]]])(
      'takes the source its importer resolves, not the stored one (entries: %p)',
      async entryPaths => {
        expectResolvedSource(await build(entryPaths));
        expect(localParams.transformFn).toHaveBeenCalledWith(
          virtualPath,
          resolved,
        );
      },
    );

    // Resolves when the transform of the given file starts, which is after
    // the visit that discovered it has recorded its own result.
    const transformStarted = (filePath: string): Promise<void> =>
      new Promise(resolve => {
        const transform = params.transformFn;
        params.transformFn = jest.fn(async (path, source) => {
          if (path === filePath) {
            resolve();
          }
          return transform(path, source);
        });
      });

    test('takes the resolved source when the visit with the stored source finishes last', async () => {
      // `/baz` is a dependency of the resolved source only.
      const resolvedVisitRecorded = transformStarted(p('/baz'));
      beforeVirtualTransformSettles.set(
        stored.sha1,
        () => resolvedVisitRecorded,
      );

      expectResolvedSource(await build([modulePath, p('/bundle')]));
    });

    test.each([
      [
        'transform',
        () => {
          // Thrown after the visit with the resolved source has started.
          const resolvedVisitRecorded = transformStarted(p('/baz'));
          beforeVirtualTransformSettles.set(stored.sha1, async () => {
            await resolvedVisitRecorded;
            throw new BadTransformError();
          });
        },
      ],
      [
        'resolve',
        () => {
          virtualDeps.set(stored.sha1, [makeTransformDep('does-not-exist')]);
        },
      ],
    ])(
      'discards an error from the %s of the stored source',
      async (_, setUp) => {
        setUp();
        expectResolvedSource(await build([modulePath, p('/bundle')]));
      },
    );

    test.each([[['importer', 'virtual']], [['virtual', 'importer']]])(
      'takes the source another virtual module entry resolves (entries: %p)',
      async order => {
        const importerPath = p('/importer.js');
        const importerModulePath = deriveVirtualModulePath(importerPath);
        transformDeps.set(importerPath, [makeTransformDep('virtual')]);
        const entryPaths = {importer: importerModulePath, virtual: modulePath};

        expectResolvedSource(
          await buildSubgraph(
            new Set(order.map(name => entryPaths[name])),
            new Map([
              [modulePath, stored],
              [
                importerModulePath,
                {
                  type: 'buffer',
                  source: Buffer.from('importer'),
                  sha1: 'c'.repeat(40),
                },
              ],
            ]),
            localParams,
          ),
        );
      },
    );

    test('returns an error from the resolved source', async () => {
      virtualDeps.set(resolved.sha1, [makeTransformDep('does-not-exist')]);

      const {errors, moduleData} = await build([modulePath, p('/bundle')]);

      expect([...errors]).toEqual([[modulePath, new DoesNotExistError()]]);
      expect(moduleData.has(modulePath)).toBe(false);
    });

    test('visits with the stored source when no importer is visited', async () => {
      const {errors, moduleData} = await build([modulePath]);

      expect([...errors]).toEqual([]);
      expect(
        nullthrows(moduleData.get(modulePath)).getSource().toString(),
      ).toBe('stored');
    });

    test('visits once when its importer resolves the stored source', async () => {
      const {moduleData} = await build([modulePath, p('/bundle')], resolved);

      expect(
        nullthrows(moduleData.get(modulePath)).getSource().toString(),
      ).toBe('resolved');
      expect(
        localParams.transformFn.mock.calls.filter(
          ([path]) => path === virtualPath,
        ),
      ).toHaveLength(1);
    });
  });

  test('does not treat a file resolution to a namespaced path as a virtual module', async () => {
    const modulePath = deriveVirtualModulePath(p('/foo'));
    transformDeps.set(modulePath, []);

    await buildSubgraph(new Set([p('/bundle')]), new Map(), {
      ...params,
      resolve: (): BundlerResolution => ({
        type: 'sourceFile',
        filePath: modulePath,
      }),
    });

    expect(params.transformFn).toHaveBeenCalledWith(modulePath, undefined);
    expect(params.transformFn).not.toHaveBeenCalledWith(
      p('/foo'),
      expect.anything(),
    );
  });

  test('returns errors thrown by the transformer', async () => {
    transformDeps.set(p('/bar'), [makeTransformDep('bad')]);
    const result = await buildSubgraph(
      new Set([p('/bundle')]),
      new Map(),
      params,
    );
    expect([...result.errors]).toEqual([[p('/bad'), new BadTransformError()]]);
  });

  test('returns errors thrown by the resolver', async () => {
    transformDeps.set(p('/bar'), [makeTransformDep('does-not-exist')]);
    const result = await buildSubgraph(
      new Set([p('/bundle')]),
      new Map(),
      params,
    );
    expect([...result.errors]).toEqual([[p('/bar'), new DoesNotExistError()]]);
  });
});
