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

import type {ResolutionObservations} from '../../DeltaBundler/types';
import type {CreateModuleResolverOptions} from '../DependencyGraph/createModuleResolver';
import type {ConfigT} from 'metro-config';
import type {ChangeEvent} from 'metro-file-map';

import DependencyGraph from '../DependencyGraph';
import createFileMap from '../DependencyGraph/createFileMap';
import createModuleResolver from '../DependencyGraph/createModuleResolver';
import {getDefaultConfig} from 'metro-config';
import path from 'node:path';

jest.mock('../DependencyGraph/createFileMap');
jest.mock('../DependencyGraph/createModuleResolver');

type FunctionMock = JestMockFn<ReadonlyArray<unknown>, unknown>;
type CreateModuleResolverMock = JestMockFn<
  [CreateModuleResolverOptions],
  unknown,
>;

// $FlowFixMe[incompatible-type] Jest automocks the default export
const mockCreateFileMap: FunctionMock = createFileMap;
// $FlowFixMe[incompatible-type] Jest automocks the default export
const mockCreateModuleResolver: CreateModuleResolverMock = createModuleResolver;

describe('DependencyGraph', () => {
  let config: ConfigT;
  let fileMapEnd;

  beforeEach(() => {
    config = {
      ...getDefaultConfig.getDefaultValues('/'),
      reporter: {update: jest.fn()},
    };
    fileMapEnd = jest.fn().mockResolvedValue();
  });

  test('ends the file map when the build fails', async () => {
    const error = new Error('Crawl failed');
    mockCreateFileMap.mockReturnValue({
      fileMap: {
        build: jest.fn().mockRejectedValue(error),
        end: fileMapEnd,
        on: jest.fn(),
        setMaxListeners: jest.fn(),
      },
      hasteMap: {},
      dependencyPlugin: null,
    });

    const depGraph = new DependencyGraph(config);

    await expect(depGraph.ready()).rejects.toBe(error);
    await expect(depGraph.end()).resolves.toBeUndefined();
    expect(fileMapEnd).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['with', {canonicalPath: 'pkg/package.json'}, 0],
    ['without', {}, 1],
  ])(
    'observes the closest package.json from a hierarchicalLookup %s its canonical path',
    async (_, extraFields, expectedLookups) => {
      // The package cache reads the manifest from disk, so it must exist.
      const packageJsonPath = path.resolve(__dirname, '../../../package.json');
      const fileSystem = {
        hierarchicalLookup: jest.fn(() => ({
          absolutePath: packageJsonPath,
          containerRelativePath: 'foo.js',
          ...extraFields,
        })),
        lookup: jest.fn(() => ({
          exists: true,
          canonicalPath: 'pkg/package.json',
          realPath: packageJsonPath,
          type: 'f',
        })),
      };
      mockCreateFileMap.mockReturnValue({
        fileMap: {
          addRoot: jest.fn().mockResolvedValue(),
          build: jest.fn().mockResolvedValue({fileSystem}),
          end: fileMapEnd,
          on: jest.fn(),
          setMaxListeners: jest.fn(),
        },
        hasteMap: null,
        dependencyPlugin: null,
      });
      const depGraph = new DependencyGraph(config);
      await depGraph.ready();
      // The package cache the graph gives its resolver
      const {packageCache} = mockCreateModuleResolver.mock.lastCall[0];
      const observations = {
        existence: new Set<string>(),
        content: new Set<string>(),
      };

      expect(
        packageCache.getPackageForModule(
          path.join(path.dirname(packageJsonPath), 'foo.js'),
          observations,
        ),
      ).toMatchObject({
        packageRelativePath: 'foo.js',
        rootPath: path.dirname(packageJsonPath),
      });
      expect(observations.content).toEqual(new Set(['pkg/package.json']));
      expect(fileSystem.lookup).toHaveBeenCalledTimes(expectedLookups);
    },
  );

  describe('unstable_getInvalidatedModules', () => {
    const dependency = {
      name: './foo',
      data: {key: 'foo', asyncType: null, isESMImport: false, locs: []},
    };
    const changeEvent = ({
      added = [],
      modified = [],
    }: {
      added?: ReadonlyArray<string>,
      modified?: ReadonlyArray<string>,
    }): ChangeEvent => ({
      changes: {
        addedDirectories: [],
        removedDirectories: [],
        addedFiles: added.map(file => [file, {isSymlink: false}]),
        modifiedFiles: modified.map(file => [file, {isSymlink: false}]),
        removedFiles: [],
      },
      pluginChanges: new Map(),
      rootDir: '/',
    });
    let resolveDependency;
    let emitChange: (changeEvent: ChangeEvent) => void;

    async function createDependencyGraph(
      unstable_incrementalResolution: boolean,
    ): Promise<DependencyGraph> {
      const depGraph = new DependencyGraph({
        ...config,
        resolver: {...config.resolver, unstable_incrementalResolution},
      });
      await depGraph.ready();
      return depGraph;
    }

    beforeEach(() => {
      const listeners = new Map<string, (changeEvent: ChangeEvent) => void>();
      emitChange = event => listeners.get('change')?.(event);
      mockCreateFileMap.mockReturnValue({
        fileMap: {
          addRoot: jest.fn().mockResolvedValue(),
          build: jest.fn().mockResolvedValue({fileSystem: {}}),
          end: fileMapEnd,
          on: (
            eventName: string,
            listener: (changeEvent: ChangeEvent) => void,
          ) => {
            listeners.set(eventName, listener);
          },
          setMaxListeners: jest.fn(),
        },
        hasteMap: null,
        dependencyPlugin: null,
      });
      resolveDependency = jest.fn(
        (
          originModulePath,
          dependency,
          allowHaste,
          platform,
          resolverOptions,
          observations: ?{...ResolutionObservations},
        ) => {
          observations?.lookups.push({
            existence: ['foo.js', 'foo.ios.js'],
            content: [],
          });
          return {type: 'sourceFile', filePath: '/foo.js'};
        },
      );
      mockCreateModuleResolver.mockReturnValue({resolveDependency});
    });

    test.each([
      [true, new Set(['/a.js'])],
      [false, null],
    ])(
      'with unstable_incrementalResolution %p, gives %p for a change that invalidates a resolution',
      async (unstable_incrementalResolution, expected) => {
        const depGraph = await createDependencyGraph(
          unstable_incrementalResolution,
        );
        depGraph.resolveDependency('/a.js', dependency, 'ios', {dev: true});

        const added = changeEvent({added: ['foo.ios.js']});
        emitChange(added);

        expect(depGraph.unstable_getInvalidatedModules(added)).toEqual(
          expected,
        );
      },
    );

    test.each([[true], [false]])(
      'with unstable_incrementalResolution %p, a resolution is held until a change',
      async unstable_incrementalResolution => {
        const depGraph = await createDependencyGraph(
          unstable_incrementalResolution,
        );
        const resolve = () =>
          depGraph.resolveDependency('/a.js', dependency, 'ios', {dev: true});

        expect(resolve()).toBe(resolve());
        expect(resolveDependency).toHaveBeenCalledTimes(1);

        emitChange(changeEvent({modified: ['unrelated.js']}));
        resolve();
        expect(resolveDependency).toHaveBeenCalledTimes(2);
      },
    );
  });
});
