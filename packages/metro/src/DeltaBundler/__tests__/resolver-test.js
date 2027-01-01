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

import type {ResolverInputOptions} from '../../shared/types';
import type {BundlerResolution, TransformResultDependency} from '../types';
import type {InputConfigT} from 'metro-config';
import type {CustomResolver, Resolution} from 'metro-resolver';

const {getDefaultConfig, mergeConfig} = require('metro-config');
const {AmbiguousModuleResolutionError} = require('metro-core');
const {
  DuplicateHasteCandidatesError,
  default: {H: Haste},
} = require('metro-file-map');
const path = require('node:path');

const mockPlatform = process.platform;

jest.useRealTimers();
jest
  // It's noticeably faster to prevent running watchman from FileWatcher.
  .mock('node:child_process', () => ({}))
  .mock('node:os', () => ({
    ...jest.requireActual('node:os'),
    platform: () => 'test',
    tmpdir: () => (mockPlatform === 'win32' ? 'C:\\tmp' : '/tmp'),
    hostname: () => 'testhost',
    endianness: () => 'LE',
    release: () => '',
  }))
  .spyOn(console, 'warn')
  .mockImplementation(() => {});

jest.setTimeout(10000);

let fs;
let resolver;

type MockFSDirContents = Readonly<{
  [name: string]: string | MockFSDirContents,
}>;

function dep(name: string): TransformResultDependency {
  return {
    name,
    data: {
      asyncType: null,
      isESMImport: false,
      key: name,
      locs: [],
    },
  };
}

['linux', 'win32'].forEach(osPlatform => {
  function setMockFileSystem(object: MockFSDirContents) {
    const root = p('/root');

    fs.mkdirSync(root);
    fs.mkdirSync(p('/tmp'));
    mockDir(root, object);
  }

  function mockFileImport(importStatement: string) {
    return `import foo from 'bar';\n${importStatement}\nimport bar from 'foo';`;
  }

  function mockDir(dirPath: string, desc: MockFSDirContents): void {
    for (const entName in desc) {
      const ent = desc[entName];

      const entPath = jest.requireMock('node:path').join(dirPath, entName);
      if (typeof ent === 'string') {
        fs.writeFileSync(entPath, ent);
        continue;
      }
      if (typeof ent !== 'object') {
        throw new Error(require('node:util').format('invalid entity:', ent));
      }
      fs.mkdirSync(entPath);
      mockDir(entPath, ent);
    }
  }

  const defaultConfig: InputConfigT = {
    resolver: {
      assetExts: ['png', 'jpg'],
      assetResolutions: ['1', '1.5', '2', '3', '4'],
      // This pattern is not expected to match anything.
      blockList: /.^/,
      nodeModulesPaths: [],
      platforms: ['ios', 'android'],
      resolverMainFields: ['react-native', 'browser', 'main'],
      sourceExts: ['js', 'json'],
      useWatchman: false,
    },
    watcher: {
      additionalExts: ['cjs', 'mjs'],
    },
    maxWorkers: 1,
    projectRoot: p('/root'),
    reporter: require('../../lib/reporting').nullReporter,
    transformer: {},
    watchFolders: [p('/root')],
  };

  async function createResolver(config: InputConfigT = {}, platform?: string) {
    const DependencyGraph = require('../../node-haste/DependencyGraph').default;
    const {
      createObservations,
    } = require('../../node-haste/DependencyGraph/ModuleResolution');
    const dependencyGraph = new DependencyGraph(
      mergeConfig(await getDefaultConfig(p('/root')), defaultConfig, config),
    );
    await dependencyGraph.ready();

    return {
      // Resolves without the resolution cache, and gives what the lookups it
      // made observed.
      observe: (
        from: string,
        dependency: TransformResultDependency,
      ): {
        resolution: BundlerResolution,
        observations: {
          existence: Set<string>,
          content: Set<string>,
          haste: ?Set<string>,
        },
      } => {
        const observations = createObservations();
        // $FlowFixMe[prop-missing] - The module resolver is private, and is the only way to read what a resolution observed.
        const resolution = dependencyGraph._moduleResolver.resolveDependency(
          from,
          dependency,
          true,
          platform ?? null,
          {dev: true},
          observations,
        );
        const existence = new Set<string>();
        const content = new Set<string>();
        for (const lookup of observations.lookups) {
          if (typeof lookup === 'string') {
            existence.add(lookup);
          } else {
            lookup.existence.forEach(canonicalPath =>
              existence.add(canonicalPath),
            );
            lookup.content.forEach(canonicalPath => content.add(canonicalPath));
          }
        }
        return {
          resolution,
          observations: {existence, content, haste: observations.haste},
        };
      },
      resolve: (
        from: string,
        dependency: TransformResultDependency,
        resolverOptions?: ResolverInputOptions = {dev: true},
        options?: {assumeFlatNodeModules: boolean},
      ) =>
        dependencyGraph.resolveDependency(
          from,
          dependency,
          platform ?? null,
          resolverOptions,
          options,
        ),
      end: () => dependencyGraph.end(),
    };
  }

  function p(posixPath: string): string {
    if (osPlatform === 'win32') {
      return path.win32.join('C:\\', ...posixPath.split('/'));
    }

    return posixPath;
  }

  const joinPath = osPlatform === 'win32' ? path.win32.join : path.posix.join;

  describe(osPlatform, () => {
    let originalError = console.error;
    beforeEach(() => {
      jest.resetModules();

      Object.defineProperty(process, 'platform', {
        configurable: true,
        enumerable: true,
        value: osPlatform,
      });

      if (osPlatform === 'win32') {
        const mockPath = jest.requireActual<{win32: unknown}>('path');
        jest.mock('node:path', () => mockPath.win32);
        jest.mock(
          'node:fs',
          () => new (require('metro-memory-fs'))({platform: 'win32'}),
        );
      } else {
        const mockPath = jest.requireActual<{posix: unknown}>('path');
        jest.mock('node:path', () => mockPath.posix);
        jest.mock('node:fs', () => new (require('metro-memory-fs'))());
      }

      jest.requireMock('node:os').tmpdir = () => p('/tmp');

      // Node resolves Metro's own metro-runtime and `@babel/runtime` to paths
      // on the host, which are not valid for the platform under test.
      jest.doMock('../../lib/metroRuntime', () => ({
        getMetroRuntimePackageJsonPath: () =>
          p('/root/node_modules/metro-runtime/package.json'),
      }));
      jest.doMock('../../lib/metroBabelRuntime', () => ({
        getMetroBabelRuntimePackageJsonPath: () =>
          p('/root/node_modules/@babel/runtime/package.json'),
      }));

      fs = jest.requireMock('node:fs');
      originalError = console.error;
      // $FlowFixMe[cannot-write]
      console.error = jest.fn((...args) => {
        // Silence expected errors that we assert on later
        if (
          typeof args[0] === 'string' &&
          args[0].startsWith('metro-file-map:')
        ) {
          return;
        }
        // $FlowFixMe[incompatible-type]
        originalError(...args);
      });
    });

    afterEach(async () => {
      try {
        if (resolver) {
          await resolver.end();
        }
      } finally {
        // $FlowFixMe[cannot-write]
        console.error = originalError;
      }
    });

    describe('relative paths', () => {
      test('resolves standard relative paths with extension', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.js': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/index.js'), dep('./a.js'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });

      test('resolves relative paths without extension', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.js': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });

      test('resolves extensions correctly', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.js': '',
          'a.js.another': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });

      test('resolves shorthand syntax for parent directory', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.js': '',
          folderA: {
            'foo.js': '',
            'index.js': '',
            folderB: {
              'foo.js': '',
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();

        expect(
          resolver.resolve(p('/root/folderA/folderB/foo.js'), dep('..')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/folderA/index.js')});
        expect(
          resolver.resolve(p('/root/folderA/folderB/index.js'), dep('..')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/folderA/index.js')});
        expect(resolver.resolve(p('/root/folderA/foo.js'), dep('..'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/index.js'),
        });
      });

      test('resolves shorthand syntax for relative index module', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.js': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/foo.js'), dep('.'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/index.js'),
        });
      });

      test('resolves shorthand syntax for nested relative index module with resolution cache', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.js': '',
          folderA: {
            'foo.js': '',
            'index.js': '',
          },
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/foo.js'), dep('.'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/index.js'),
        });
        expect(resolver.resolve(p('/root/folderA/foo.js'), dep('.'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/folderA/index.js'),
        });
      });

      test('resolves custom extensions in the correct order', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.another': '',
          'a.js': '',
        });

        const {resolve, end} = await createResolver({
          resolver: {sourceExts: ['another', 'js']},
        });
        expect(resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.another'),
        });
        await end();

        resolver = await createResolver({
          resolver: {sourceExts: ['js', 'another']},
        });
        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });

      test('fails when trying to implicitly require an extension not listed in sourceExts', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import root from './a.another';"),
          'a.another': '',
        });

        resolver = await createResolver();
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./a.another')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('omits the code frame for a missing optional dependency', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import a from './a';"),
        });

        resolver = await createResolver();
        const optionalDep = dep('./a');
        expect(() =>
          resolver.resolve(p('/root/index.js'), {
            ...optionalDep,
            data: {...optionalDep.data, isOptional: true},
          }),
        ).toThrow(/^(?![\s\S]*import a from)Unable to resolve module/);
        expect(() =>
          resolver.resolve(p('/root/index.js'), optionalDep),
        ).toThrow(/import a from '\.\/a'/);
      });

      test('resolves relative paths on different folders', async () => {
        setMockFileSystem({
          'index.js': '',
          folder: {
            'foo.js': '',
            'index.js': '',
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('./folder/foo')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/folder/foo.js'),
        });
        expect(resolver.resolve(p('/root/index.js'), dep('./folder'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/folder/index.js'),
        });
        expect(resolver.resolve(p('/root/index.js'), dep('./folder/'))).toEqual(
          {
            type: 'sourceFile',
            filePath: p('/root/folder/index.js'),
          },
        );
      });

      test('resolves files when there is a folder with the same name', async () => {
        setMockFileSystem({
          'index.js': '',
          folder: {
            'index.js': '',
          },
          'folder.js': '',
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('./folder'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/folder.js'),
        });
        expect(
          resolver.resolve(p('/root/index.js'), dep('./folder.js')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/folder.js'),
        });
      });

      describe('with additional files included in the file map (watcher.additionalExts)', () => {
        test('resolves modules outside sourceExts when required explicitly', async () => {
          setMockFileSystem({
            'index.js': mockFileImport("import a from './a.cjs';"),
            'a.cjs': '',
          });

          resolver = await createResolver({
            resolver: {
              sourceExts: ['js', 'json'],
            },
            watcher: {
              additionalExts: ['cjs'],
            },
          });
          expect(resolver.resolve(p('/root/index.js'), dep('./a.cjs'))).toEqual(
            {
              type: 'sourceFile',
              filePath: p('/root/a.cjs'),
            },
          );
        });

        test('fails when implicitly requiring a file outside sourceExts', async () => {
          setMockFileSystem({
            'index.js': mockFileImport("import a from './a';"),
            'a.cjs': '',
          });

          resolver = await createResolver({
            resolver: {
              sourceExts: ['js', 'json'],
            },
            watcher: {
              additionalExts: ['cjs'],
            },
          });
          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('./a')),
          ).toThrowErrorMatchingSnapshot();
        });
      });
    });

    describe('blockList config param', () => {
      test('hides files matching a pattern in a blockList array', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.js': '',
          'blocked.js': '',
        });

        resolver = await createResolver({
          resolver: {blockList: [/blocked\.js$/]},
        });

        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./blocked')),
        ).toThrow(/Unable to resolve module \.\/blocked/);
      });

      test('does not hide any file with an empty blockList array', async () => {
        setMockFileSystem({
          'index.js': '',
          'a.js': '',
        });

        resolver = await createResolver({resolver: {blockList: []}});

        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });
    });

    describe('absolute paths', () => {
      test('supports requiring absolute paths', async () => {
        setMockFileSystem({
          'index.js': '',
          folder: {
            'index.js': '',
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(
            p('/root/index.js'),
            dep(p('/root/folder/index.js')),
          ),
        ).toEqual({type: 'sourceFile', filePath: p('/root/folder/index.js')});
      });
    });

    describe('packages in node_modules/', () => {
      test('resolves package.json files as normal modules', async () => {
        setMockFileSystem({
          'index.js': '',
          'package.json': JSON.stringify({name: 'package'}),
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('./package.json')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/package.json')});
      });

      test('finds nested packages in node_modules', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import qux from 'qux';"),
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'index.js': '',
              node_modules: {
                bar: {
                  'package.json': JSON.stringify({name: 'bar'}),
                  'index.js': '',
                },
                qux: {
                  'package.json': JSON.stringify({name: 'bar'}),
                  'index.js': '',
                },
              },
            },
            bar: {
              'package.json': JSON.stringify({name: 'bar'}),
              'index.js': '',
            },
            baz: {
              'package.json': JSON.stringify({name: 'baz'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('bar'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/bar/index.js'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('qux')),
        ).toThrowErrorMatchingSnapshot();
        expect(
          resolver.resolve(p('/root/node_modules/foo/index.js'), dep('bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/node_modules/bar/index.js'),
        });
        expect(
          resolver.resolve(p('/root/node_modules/foo/index.js'), dep('baz')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/baz/index.js'),
        });
      });

      test('can require specific files inside a package', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'index.js': '',
              lib: {'foo.js': '', 'index.js': ''},
            },
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('foo/lib/foo')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/lib/foo.js'),
        });
        expect(resolver.resolve(p('/root/index.js'), dep('foo/lib'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/lib/index.js'),
        });
      });

      test.each([
        ['foo/.', 'lib/m.js'],
        ['foo/lib/.', 'lib/index.js'],
      ])(
        'resolves %s, a package subpath ending in "."',
        async (name, expected) => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {
              foo: {
                'package.json': JSON.stringify({name: 'foo', main: 'lib/m.js'}),
                lib: {'m.js': '', 'index.js': ''},
              },
            },
          });

          resolver = await createResolver();
          expect(resolver.resolve(p('/root/index.js'), dep(name))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/node_modules/foo/' + expected),
          });
        },
      );

      test('finds the appropriate node_modules folder', async () => {
        setMockFileSystem({
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'index.js': '',
            },
          },
          lib: {
            'index.js': '',
            subfolder: {
              anotherSubfolder: {'index.js': ''},
              node_modules: {
                foo: {
                  'package.json': JSON.stringify({name: 'foo'}),
                  'index.js': '',
                },
              },
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/lib/index.js'), dep('foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
        expect(
          resolver.resolve(
            p('/root/lib/subfolder/anotherSubfolder/index.js'),
            dep('foo'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/lib/subfolder/node_modules/foo/index.js'),
        });
      });

      test('caches the closest node_modules folder if a flat layout is assumed', async () => {
        setMockFileSystem({
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'index.js': '',
            },
          },
          lib: {
            'index.js': '',
            subfolder: {
              anotherSubfolder: {'index.js': ''},
              node_modules: {
                foo: {
                  'package.json': JSON.stringify({name: 'foo'}),
                  'index.js': '',
                },
              },
            },
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/lib/index.js'), dep('foo'), undefined, {
            assumeFlatNodeModules: true,
          }),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
        expect(
          resolver.resolve(
            p('/root/lib/subfolder/anotherSubfolder/index.js'),
            dep('foo'),
            undefined,
            {assumeFlatNodeModules: true},
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
      });

      test('works with packages with a .js extension', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            'sha.js': {
              'package.json': JSON.stringify({name: 'sha.js'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('sha.js'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/sha.js/index.js'),
        });
      });

      test('works with one-character packages', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            Y: {
              'package.json': JSON.stringify({name: 'Y'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('Y'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/Y/index.js'),
        });
      });

      test('uses the folder name and not the name in the package.json', async () => {
        setMockFileSystem({
          'index.js': mockFileImport(
            "import * as invalidName from 'invalidName';",
          ),
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'invalidName'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();

        // TODO: Should we fail here?
        expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('invalidName')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('fails if there is no package.json', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();

        // TODO: Is this behaviour correct?
        expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
      });

      test('resolves main package module to index.js by default', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('aPackage'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/index.js'),
        });
      });

      test('resolves main field correctly if it is a folder', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                main: 'lib/',
              }),
              lib: {
                'index.js': '',
              },
            },
          },
        });

        resolver = await createResolver();
        expect(resolver.resolve(p('/root/index.js'), dep('aPackage'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/lib/index.js'),
        });
      });

      test('resolves main field correctly for a fully specified module included by watcher.additionalExts', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'package.json': JSON.stringify({
                name: 'foo',
                main: './main.cjs',
              }),
              'main.cjs': '',
            },
          },
        });

        resolver = await createResolver({
          watcher: {
            additionalExts: ['cjs'],
          },
        });
        expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/main.cjs'),
        });
      });

      test('allows package names with dots', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            'leftpad.js': {
              'package.json': JSON.stringify({name: 'leftpad.js'}),
              'index.js': '',
            },
            'x.y.z': {
              'package.json': JSON.stringify({name: 'x.y.z'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('leftpad.js')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/leftpad.js/index.js'),
        });
        expect(resolver.resolve(p('/root/index.js'), dep('x.y.z'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/x.y.z/index.js'),
        });
      });

      test('allows relative requires against packages', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                main: 'main',
              }),
              'main.js': '',
            },
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('./node_modules/aPackage')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/main.js'),
        });
      });

      test('allows to require package sub-dirs', async () => {
        // $FlowFixMe[cannot-write]
        console.warn = jest.fn();
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              lib: {foo: {'bar.js': ''}},
            },
          },
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('aPackage/lib/foo/bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/lib/foo/bar.js'),
        });
      });

      ['browser', 'react-native'].forEach(browserField => {
        describe(`${browserField} field in package.json`, () => {
          test('supports simple field', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: 'client.js',
                  }),
                  'client.js': '',
                },
              },
            });

            resolver = await createResolver();
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
          });

          test('overrides the main field', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    main: 'another.js',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: 'client.js',
                  }),
                  'client.js': '',
                },
              },
            });

            resolver = await createResolver();
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
          });

          test('can omit file extension', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: 'client',
                  }),
                  'client.js': '',
                },
              },
            });

            resolver = await createResolver();
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
          });

          test('resolves mappings from external calls', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    main: 'main.js',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {'main.js': 'client.js'},
                  }),
                  'client.js': '',
                  'main.js': '',
                },
              },
            });

            resolver = await createResolver();
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
            // TODO: Is this behaviour correct?
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage/main.js')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/main.js'),
            });
          });

          test('resolves mappings without extensions', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    main: 'main.js',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {'./main': './client'},
                  }),
                  'client.js': '',
                  'main.js': '',
                },
              },
            });

            resolver = await createResolver();
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage/main')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/client.js'),
            });
          });

          test('resolves mappings from internal calls', async () => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    main: 'main.js',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {
                      './main.js': 'main-client.js',
                      'foo.js': 'foo-client.js',
                      './dir/file.js': 'dir/file-client.js',
                      './dir': 'dir/file-client.js',
                    },
                  }),
                  'index.js': mockFileImport("import f from './foo.js';"),
                  'main-client.js': '',
                  'foo-client.js': '',
                  dir: {
                    'index.js': '',
                    'file-client.js': '',
                  },
                },
              },
            });

            resolver = await createResolver();

            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./main.js'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/main-client.js'),
            });
            // TODO: Is this behaviour correct?
            expect(() =>
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./foo.js'),
              ),
            ).toThrowErrorMatchingSnapshot();
            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./dir/file'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/dir/file-client.js'),
            });
            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./dir'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/dir/file-client.js'),
            });
            // TODO: Is this behaviour correct?
            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./dir/index'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/dir/index.js'),
            });
            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/dir/index.js'),
                dep('../main'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/main-client.js'),
            });
          });

          test('resolves mappings to other packages', async () => {
            setMockFileSystem({
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {
                      'left-pad': 'left-pad-browser',
                    },
                  }),
                  'index.js': mockFileImport(
                    "import main from 'left-pad/main';",
                  ),
                },
                'left-pad-browser': {
                  'package.json': JSON.stringify({
                    name: 'left-pad-browser',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {'./main.js': 'main-client'},
                  }),
                  'index.js': '',
                  'main-client.js': '',
                },
              },
            });

            resolver = await createResolver();

            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('left-pad'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/left-pad-browser/index.js'),
            });
            // TODO: Is this behaviour expected?
            expect(() =>
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('left-pad/main'),
              ),
            ).toThrowErrorMatchingSnapshot();
          });

          test('supports mapping a package to a file', async () => {
            setMockFileSystem({
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {
                      'left-pad': './left-pad-browser',
                    },
                  }),
                  'index.js': '',
                  './left-pad-browser.js': '',
                },
              },
            });

            resolver = await createResolver();

            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('left-pad'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/aPackage/left-pad-browser.js'),
            });
          });

          test('supports excluding a package', async () => {
            setMockFileSystem({
              'emptyModule.js': '',
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {
                      'left-pad': false,
                    },
                  }),
                  'index.js': '',
                },
                'left-pad': {
                  'package.json': JSON.stringify({
                    name: 'left-pad',
                  }),
                  'index.js': '',
                  'foo.js': '',
                },
              },
            });

            resolver = await createResolver({
              resolver: {emptyModulePath: p('/root/emptyModule.js')},
            });

            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('left-pad'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/emptyModule.js'),
            });
            // Existing limitation: Subpaths of a package are not redirected by
            // a base package name redirection in "browser"
            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('left-pad/foo'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/node_modules/left-pad/foo.js'),
            });
          });

          test('supports excluding a package when the empty module is a relative path', async () => {
            setMockFileSystem({
              'emptyModule.js': '',
              'index.js': '',
              node_modules: {
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {
                      './foo.js': false,
                    },
                  }),
                  'index.js': '',
                },
              },
            });

            resolver = await createResolver({
              resolver: {emptyModulePath: './emptyModule.js'},
            });

            expect(
              resolver.resolve(
                p('/root/node_modules/aPackage/index.js'),
                dep('./foo'),
              ),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/emptyModule.js'),
            });
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage/foo')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/emptyModule.js'),
            });
            expect(
              resolver.resolve(p('/root/index.js'), dep('aPackage/foo.js')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p('/root/emptyModule.js'),
            });
          });
        });
      });

      test('uses react-native field before browser field', async () => {
        setMockFileSystem({
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                'react-native': {'left-pad': './left-pad-react-native'},
                browser: {'left-pad': './left-pad-browser'},
              }),
              'index.js': '',
              './left-pad-react-native.js': '',
            },
          },
        });

        resolver = await createResolver();

        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('left-pad'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/left-pad-react-native.js'),
        });
      });

      test('works with custom main fields', async () => {
        setMockFileSystem({
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                'custom-field': {'left-pad': './left-pad-custom'},
                browser: {'left-pad': './left-pad-browser'},
              }),
              'index.js': '',
              './left-pad-custom.js': '',
            },
          },
        });

        resolver = await createResolver({
          resolver: {resolverMainFields: ['custom-field', 'browser']},
        });

        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('left-pad'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/left-pad-custom.js'),
        });
      });

      test('merges custom main fields', async () => {
        setMockFileSystem({
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                'custom-field': {'left-pad': './left-pad-custom'},
                browser: {jest: './jest-browser'},
              }),
              'index.js': '',
              './left-pad-custom.js': '',
              './jest-browser.js': '',
            },
          },
        });

        resolver = await createResolver({
          resolver: {resolverMainFields: ['custom-field', 'browser']},
        });

        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('left-pad'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/left-pad-custom.js'),
        });
        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('jest'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/jest-browser.js'),
        });
      });

      test('uses main attribute from custom main fields', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                'custom-field': './main-custom',
              }),
              './main-custom.js': '',
            },
          },
        });

        resolver = await createResolver({
          resolver: {resolverMainFields: ['custom-field']},
        });
        expect(
          resolver.resolve(p('/root/node_modules/index.js'), dep('aPackage')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/aPackage/main-custom.js'),
        });
      });

      // These pin which package's "browser" field applies to files reached
      // through a symlink. A symlinked directory's target is checked before
      // continuing up from the link's parent, and a symlinked file is scoped
      // by where the link is. This behavior isn't covered by any spec.
      //
      // The tests map `.ios.js` files because a "browser" key for a `.js` or
      // `.json` file also matches the extensionless path, which is redirected
      // separately. Platform-specific keys are only matched per candidate
      // extension.
      describe('package scope of files reached through a symlink', () => {
        test.each([
          [true, '/root/store/pkg/dist/sub.js'],
          [false, '/root/store/pkg/sub/legacy.js'],
        ])(
          'a symlinked package with a nested package.json, with unstable_resolveExportsFromPackageRoot: %s',
          async (unstable_resolveExportsFromPackageRoot, expected) => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {},
              store: {
                pkg: {
                  'package.json': JSON.stringify({
                    name: 'pkg',
                    exports: {'./sub': './dist/sub.js'},
                  }),
                  dist: {'sub.js': ''},
                  sub: {
                    'package.json': JSON.stringify({main: './legacy.js'}),
                    'legacy.js': '',
                  },
                },
              },
            });
            fs.symlinkSync(p('/root/store/pkg'), p('/root/node_modules/pkg'));

            resolver = await createResolver(
              {
                resolver: {
                  unstable_enablePackageExports: true,
                  unstable_resolveExportsFromPackageRoot,
                },
              },
              'ios',
            );
            expect(
              resolver.resolve(p('/root/index.js'), dep('pkg/sub')),
            ).toEqual({
              type: 'sourceFile',
              filePath: p(expected),
            });
          },
        );

        test.each([
          [
            '"exports"',
            {exports: {'./sub': './image.png/'}},
            'pkg/sub',
            'node_modules/pkg/index.js',
          ],
          [
            '"imports"',
            {imports: {'#sub': './image.png/'}},
            '#sub',
            'node_modules/pkg/index.js',
          ],
        ])(
          'an asset target with a trailing slash in %s',
          async (_, manifest, specifier, origin) => {
            setMockFileSystem({
              'index.js': '',
              node_modules: {
                pkg: {
                  'package.json': JSON.stringify({name: 'pkg', ...manifest}),
                  'index.js': '',
                  'image.png': '',
                },
              },
            });

            resolver = await createResolver(
              {resolver: {unstable_enablePackageExports: true}},
              'ios',
            );
            expect(() =>
              resolver.resolve(p('/root/' + origin), dep(specifier)),
            ).toThrow();
          },
        );

        test('a "browser" spec redirection in a symlinked package with no root package.json', async () => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {},
            store: {
              pkg: {
                sub: {
                  'package.json': JSON.stringify({
                    browser: {'./a.js': './b.js'},
                    exports: {'./b.js': './from-exports.js'},
                  }),
                  'a.js': '',
                  'b.js': '',
                  'from-exports.js': '',
                },
              },
            },
          });
          fs.symlinkSync(p('/root/store/pkg'), p('/root/node_modules/pkg'));

          resolver = await createResolver(
            {
              resolver: {
                unstable_enablePackageExports: true,
                unstable_resolveExportsFromPackageRoot: true,
              },
            },
            'ios',
          );
          expect(
            resolver.resolve(p('/root/index.js'), dep('pkg/sub/a.js')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/store/pkg/sub/b.js'),
          });
        });

        test('a node_modules symlink to a package root', async () => {
          setMockFileSystem({
            'index.js': '',
            store: {
              deps: {
                'package.json': JSON.stringify({
                  name: 'deps',
                  browser: {'./foo.ios.js': './foo-browser.js'},
                }),
                'foo.ios.js': '',
                'foo-browser.js': '',
              },
            },
          });
          fs.symlinkSync(p('/root/store/deps'), p('/root/node_modules'));

          resolver = await createResolver({}, 'ios');
          expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/store/deps/foo-browser.js'),
          });
        });

        test('a symlink to a node_modules directory', async () => {
          setMockFileSystem({
            'package.json': JSON.stringify({
              name: 'app',
              browser: {'./vendor/bar.ios.js': false},
            }),
            'index.js': '',
            other: {node_modules: {'bar.ios.js': ''}},
          });
          fs.symlinkSync(p('/root/other/node_modules'), p('/root/vendor'));

          resolver = await createResolver({}, 'ios');
          expect(
            resolver.resolve(p('/root/index.js'), dep('./vendor/bar')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/other/node_modules/bar.ios.js'),
          });
        });

        test('a file symlink into another package, mapped by its target package', async () => {
          setMockFileSystem({
            'package.json': JSON.stringify({name: 'app'}),
            'index.js': '',
            other: {
              pkg: {
                'package.json': JSON.stringify({
                  name: 'pkg',
                  browser: {'./lib/foo.ios.js': './lib/foo-browser.js'},
                }),
                lib: {'foo.ios.js': '', 'foo-browser.js': ''},
              },
            },
          });
          fs.symlinkSync(
            p('/root/other/pkg/lib/foo.ios.js'),
            p('/root/foo.ios.js'),
          );

          resolver = await createResolver({}, 'ios');
          expect(resolver.resolve(p('/root/index.js'), dep('./foo'))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/other/pkg/lib/foo.ios.js'),
          });
        });

        test('a file symlink into another package, mapped by the package of the link', async () => {
          setMockFileSystem({
            'package.json': JSON.stringify({
              name: 'app',
              browser: {'./foo.ios.js': false},
            }),
            'index.js': '',
            'empty.js': '',
            other: {
              pkg: {
                'package.json': JSON.stringify({name: 'pkg'}),
                lib: {'foo.ios.js': ''},
              },
            },
          });
          fs.symlinkSync(
            p('/root/other/pkg/lib/foo.ios.js'),
            p('/root/foo.ios.js'),
          );

          resolver = await createResolver(
            {resolver: {emptyModulePath: p('/root/empty.js')}},
            'ios',
          );
          expect(resolver.resolve(p('/root/index.js'), dep('./foo'))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/empty.js'),
          });
        });
      });
    });

    describe('platforms', () => {
      test('resolves platform-specific files', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import f from './foo.js';"),
          'foo.ios.js': '',
        });

        resolver = await createResolver({}, 'ios');

        expect(resolver.resolve(p('/root/index.js'), dep('./foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.ios.js'),
        });
        // TODO: Is this behaviour expected?
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./foo.js')),
        ).toThrowErrorMatchingSnapshot();
        expect(
          resolver.resolve(p('/root/index.js'), dep('./foo.ios.js')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.ios.js'),
        });
      });

      test('takes precedence over non-platform files', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.ios.js': '',
          'foo.js': '',
        });

        resolver = await createResolver({}, 'ios');

        expect(resolver.resolve(p('/root/index.js'), dep('./foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.ios.js'),
        });
        // TODO: Is this behaviour expected?
        expect(resolver.resolve(p('/root/index.js'), dep('./foo.js'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.js'),
        });
        expect(
          resolver.resolve(p('/root/index.js'), dep('./foo.ios.js')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.ios.js'),
        });
      });

      test('resolves platforms on folder index files', async () => {
        setMockFileSystem({
          'index.js': '',
          dir: {
            'index.ios.js': '',
          },
        });

        resolver = await createResolver({}, 'ios');
        expect(
          resolver.resolve(p('/root/index.js'), dep('./dir/index')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/dir/index.ios.js'),
        });
        expect(resolver.resolve(p('/root/index.js'), dep('./dir'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/dir/index.ios.js'),
        });
      });

      test('resolves platforms on the main field of node_modules packages', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'package.json': JSON.stringify({
                name: 'foo',
                main: './main',
              }),
              'main.ios.js': '',
            },
          },
        });

        resolver = await createResolver({}, 'ios');
        expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/main.ios.js'),
        });
      });

      test('does not resolve when the main field of node_modules packages when it has the extension', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'package.json': JSON.stringify({
                name: 'foo',
                main: './main.js',
              }),
              'main.ios.js': '',
            },
          },
        });

        resolver = await createResolver({}, 'ios');

        // TODO: Is this behaviour expected?
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('foo')),
        ).toThrow();
      });

      test('does not resolve when the browser mappings of node_modules packages', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            foo: {
              'package.json': JSON.stringify({
                name: 'foo',
                browser: {
                  bar: './bar-client',
                },
              }),
              'bar-client.ios.js': '',
            },
          },
        });

        resolver = await createResolver({}, 'ios');

        // TODO: Is this behaviour expected?
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('foo/bar')),
        ).toThrow();
      });

      test('supports custom platforms even if they are not configured', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.playstation.js': '',
          'foo.xbox.js': '',
        });

        const {resolve, end} = await createResolver(
          {resolver: {platforms: ['playstation']}},
          'playstation',
        );
        expect(resolve(p('/root/index.js'), dep('./foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.playstation.js'),
        });
        await end();

        resolver = await createResolver(
          {resolver: {platforms: ['playstation']}},
          'xbox',
        );
        // TODO: Is this behaviour expected?
        expect(resolver.resolve(p('/root/index.js'), dep('./foo'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/foo.xbox.js'),
        });
      });
    });

    describe('assets', () => {
      test('resolves a standard asset', async () => {
        setMockFileSystem({
          'index.js': '',
          'asset.png': '',
        });

        resolver = await createResolver();
        expect(
          resolver.resolve(p('/root/index.js'), dep('./asset.png')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/asset.png'),
        });
      });

      test('resolves asset files with resolution suffixes (matching size)', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import a from './a@1.5x.png';"),
          'a@1.5x.png': '',
          'c.png': '',
          'c@2x.png': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/index.js'), dep('./a.png'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a@1.5x.png'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./a@1.5x.png')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('resolves asset files with resolution suffixes (matching exact)', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import a from './c@2x.png';"),
          'a@1.5x.png': '',
          'c.png': '',
          'c@2x.png': '',
        });

        resolver = await createResolver();

        expect(resolver.resolve(p('/root/index.js'), dep('./c.png'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/c.png'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./c@2x.png')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('checks asset extensions case insensitively', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import a from './asset.PNG';"),
          'asset.PNG': '',
        });

        resolver = await createResolver();

        // TODO: Is this behaviour correct?
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./asset.PNG')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('resolves custom asset extensions when overriding assetExts', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import a from './asset2.png';"),
          'asset1.ast': '',
          'asset2.png': '',
        });

        resolver = await createResolver({resolver: {assetExts: ['ast']}});

        expect(
          resolver.resolve(p('/root/index.js'), dep('./asset1.ast')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/asset1.ast'),
        });
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('./asset2.png')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('resolves assets from packages in node_modules', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'asset.png': '',
            },
          },
        });

        resolver = await createResolver();

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo/asset.png')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/asset.png'),
        });
      });

      test('resolves a package whose name ends in an asset extension', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            'lodash.zip': {
              'package.json': JSON.stringify({name: 'lodash.zip'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver({
          resolver: {assetExts: ['png', 'zip']},
        });

        expect(
          resolver.resolve(p('/root/index.js'), dep('lodash.zip')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/lodash.zip/index.js'),
        });
      });

      test('resolves a directory whose name ends in an asset extension', async () => {
        setMockFileSystem({
          'index.js': '',
          'icons.png': {'index.js': ''},
        });

        resolver = await createResolver();

        expect(
          resolver.resolve(p('/root/index.js'), dep('./icons.png')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/icons.png/index.js'),
        });
      });
    });

    describe('global packages', () => {
      describe('explicitly enabled', () => {
        const config = {
          resolver: {
            enableGlobalPackages: true,
          },
        };
        test('treats any folder with a package.json as a global package', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                main: 'main.js',
              }),
              'main.js': '',
              'other.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/main.js'),
          });
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage/')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/main.js'),
          });
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage/other')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/other.js'),
          });
        });

        test('resolves main package module to index.js by default', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/index.js'),
          });
        });

        test('uses the name in the package.json as the package name', async () => {
          setMockFileSystem({
            'index.js': mockFileImport("import a from 'aPackage';"),
            aPackage: {
              'package.json': JSON.stringify({}),
              'index.js': '',
            },
            randomFolderName: {
              'package.json': JSON.stringify({name: 'bPackage'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toThrowErrorMatchingSnapshot();
          expect(
            resolver.resolve(p('/root/index.js'), dep('bPackage')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/randomFolderName/index.js'),
          });
        });

        test('uses main field from the package.json', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage', main: 'lib/'}),
              lib: {
                'index.js': '',
              },
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/lib/index.js'),
          });
        });

        test('supports package names with dots', async () => {
          setMockFileSystem({
            'index.js': '',
            'leftpad.js': {
              'package.json': JSON.stringify({name: 'leftpad.js'}),
              'index.js': '',
            },
            'x.y.z': {
              'package.json': JSON.stringify({name: 'x.y.z'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('leftpad.js')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/leftpad.js/index.js'),
          });
          expect(resolver.resolve(p('/root/index.js'), dep('x.y.z'))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/x.y.z/index.js'),
          });
        });

        test('allows relative requires against packages', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage', main: 'main'}),
              'main.js': '',
            },
            anotherPackage: {
              'package.json': JSON.stringify({name: 'bPackage', main: 'main'}),
              'main.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('./aPackage')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/main.js'),
          });
          expect(
            resolver.resolve(
              p('/root/aPackage/index.js'),
              dep('../anotherPackage'),
            ),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/anotherPackage/main.js'),
          });
        });

        test('resolution throws on multiple packages with the same name', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
            },
            anotherPackage: {
              'package.json': JSON.stringify({name: 'aPackage', main: 'main'}),
              'main.js': '',
            },
          });

          resolver = await createResolver(config);

          expect(console.warn).toHaveBeenCalledWith(
            [
              'metro-file-map: Haste module naming collision: aPackage',
              '  The following files share their name; please adjust your hasteImpl:',
              `    * ${joinPath('<rootDir>', 'aPackage', 'package.json')}`,
              `    * ${joinPath(
                '<rootDir>',
                'anotherPackage',
                'package.json',
              )}`,
              '',
            ].join('\n'),
          );

          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toThrowError(
            new AmbiguousModuleResolutionError(
              p('/root/index.js'),
              new DuplicateHasteCandidatesError(
                'aPackage',
                Haste.GENERIC_PLATFORM,
                false,
                new Map([
                  [p('/root/aPackage/package.json'), Haste.PACKAGE],
                  [p('/root/anotherPackage/package.json'), Haste.PACKAGE],
                ]),
              ),
            ).message,
          );
        });

        test('resolution throws on multiple global packages for different platforms', async () => {
          setMockFileSystem({
            'index.js': '',
            'aPackage.android.js': {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
            'aPackage.ios.js': {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config, 'ios');

          expect(console.warn).toHaveBeenCalledWith(
            [
              'metro-file-map: Haste module naming collision: aPackage',
              '  The following files share their name; please adjust your hasteImpl:',
              `    * ${joinPath(
                '<rootDir>',
                'aPackage.android.js',
                'package.json',
              )}`,
              `    * ${joinPath(
                '<rootDir>',
                'aPackage.ios.js',
                'package.json',
              )}`,
              '',
            ].join('\n'),
          );

          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toThrowError(
            new AmbiguousModuleResolutionError(
              p('/root/index.js'),
              new DuplicateHasteCandidatesError(
                'aPackage',
                Haste.GENERIC_PLATFORM,
                false,
                new Map([
                  [p('/root/aPackage.android.js/package.json'), Haste.PACKAGE],
                  [p('/root/aPackage.ios.js/package.json'), Haste.PACKAGE],
                ]),
              ),
            ).message,
          );
        });

        test('resolves global packages before node_modules packages', async () => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {
              foo: {
                'package.json': JSON.stringify({name: 'foo'}),
                'index.js': '',
              },
            },
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(resolver.resolve(p('/root/index.js'), dep('foo'))).toEqual({
            type: 'sourceFile',
            filePath: p('/root/foo/index.js'),
          });
        });

        test('allows to require global package sub-dirs', async () => {
          // $FlowFixMe[cannot-write]
          console.warn = jest.fn();
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              lib: {foo: {'bar.js': ''}},
            },
          });

          resolver = await createResolver(config);
          expect(
            resolver.resolve(p('/root/index.js'), dep('aPackage/lib/foo/bar')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/lib/foo/bar.js'),
          });
        });

        ['browser', 'react-native'].forEach(browserField => {
          describe(`${browserField} field in global packages`, () => {
            test('supports simple field', async () => {
              setMockFileSystem({
                'index.js': '',
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: 'client.js',
                  }),
                  'client.js': '',
                },
              });

              resolver = await createResolver(config);
              expect(
                resolver.resolve(p('/root/index.js'), dep('aPackage')),
              ).toEqual({
                type: 'sourceFile',
                filePath: p('/root/aPackage/client.js'),
              });
            });

            test('resolves mappings without extensions', async () => {
              setMockFileSystem({
                'index.js': '',
                aPackage: {
                  'package.json': JSON.stringify({
                    name: 'aPackage',
                    main: 'main.js',
                    // $FlowFixMe[invalid-computed-prop]
                    [browserField as string]: {'./main': './client'},
                  }),
                  'client.js': '',
                  'main.js': '',
                },
              });

              resolver = await createResolver(config);
              expect(
                resolver.resolve(p('/root/index.js'), dep('aPackage')),
              ).toEqual({
                type: 'sourceFile',
                filePath: p('/root/aPackage/client.js'),
              });
              expect(
                resolver.resolve(p('/root/index.js'), dep('aPackage/main')),
              ).toEqual({
                type: 'sourceFile',
                filePath: p('/root/aPackage/client.js'),
              });
            });
          });
        });

        test('works with custom main fields', async () => {
          setMockFileSystem({
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                'custom-field': {'left-pad': './left-pad-custom'},
                browser: {'left-pad': './left-pad-browser'},
              }),
              'index.js': '',
              './left-pad-custom.js': '',
            },
          });

          resolver = await createResolver(
            mergeConfig(defaultConfig, config, {
              resolver: {resolverMainFields: ['custom-field', 'browser']},
            }),
          );

          expect(
            resolver.resolve(p('/root/aPackage/index.js'), dep('left-pad')),
          ).toEqual({
            type: 'sourceFile',
            filePath: p('/root/aPackage/left-pad-custom.js'),
          });
        });
      });

      describe.each([
        {name: 'default config', config: {}},
        {
          name: 'explicitly disabled',
          config: {
            resolver: {
              enableGlobalPackages: false,
            },
          },
        },
      ])('$name', ({config}) => {
        test('does not resolve global packages', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                main: 'main.js',
              }),
              'main.js': '',
              'other.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage')),
          ).toThrowErrorMatchingSnapshot();
          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage/')),
          ).toThrowErrorMatchingSnapshot();
          expect(() =>
            resolver.resolve(p('/root/index.js'), dep('aPackage/other')),
          ).toThrowErrorMatchingSnapshot();
        });

        test('does not report duplicates', async () => {
          setMockFileSystem({
            'index.js': '',
            'aPackage.android.js': {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
            'aPackage.ios.js': {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          });

          resolver = await createResolver(config);
          expect(console.error).not.toHaveBeenCalled();
        });
      });
    });

    describe('hasteImpl config param', () => {
      let config;

      beforeEach(() => {
        config = {
          resolver: {
            hasteImplModulePath: path.join(
              __dirname,
              '../__fixtures__/hasteImpl.js',
            ),
            enableGlobalPackages: true,
          },
        };
      });

      test('resolves haste names globally', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
        });

        resolver = await createResolver(config);
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.js'),
        });
      });

      test('does not take file name or extension into account', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import module from 'hasteModule.js';"),
          'lib.js': mockFileImport("import invalid from 'invalidName';"),
          'hasteModule.js': '@providesModule hasteModule',
          'invalidName.js': '@providesModule anotherHasteModule',
        });

        resolver = await createResolver(config);
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('hasteModule.js')),
        ).toThrowErrorMatchingSnapshot();
        expect(() =>
          resolver.resolve(p('/root/lib.js'), dep('invalidName')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('checks for haste modules in different folder', async () => {
        setMockFileSystem({
          'index.js': '',
          dir: {subdir: {'hasteModule.js': '@providesModule hasteModule'}},
        });

        resolver = await createResolver(config);
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/dir/subdir/hasteModule.js'),
        });
      });

      test('resolution throws when there are duplicated haste names', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          'anotherHasteModule.js': '@providesModule hasteModule',
        });

        resolver = await createResolver(config);

        expect(console.warn).toHaveBeenCalledWith(
          [
            'metro-file-map: Haste module naming collision: hasteModule',
            '  The following files share their name; please adjust your hasteImpl:',
            `    * ${joinPath('<rootDir>', 'hasteModule.js')}`,
            `    * ${joinPath('<rootDir>', 'anotherHasteModule.js')}`,
            '',
          ].join('\n'),
        );

        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toThrowError(
          new AmbiguousModuleResolutionError(
            p('/root/index.js'),
            new DuplicateHasteCandidatesError(
              'hasteModule',
              Haste.GENERIC_PLATFORM,
              false,
              new Map([
                [p('/root/anotherHasteModule.js'), Haste.MODULE],
                [p('/root/hasteModule.js'), Haste.MODULE],
              ]),
            ),
          ).message,
        );
      });

      test('resolves a haste module before a package in node_modules', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          node_modules: {
            hasteModule: {
              'package.json': JSON.stringify({name: 'hasteModule'}),
              'index.js': '',
            },
          },
        });

        resolver = await createResolver(config);
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.js'),
        });
      });

      test('resolution throws when a haste module collides with a global package', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          aPackage: {
            'package.json': JSON.stringify({name: 'hasteModule'}),
          },
        });

        resolver = await createResolver(config);

        expect(console.warn).toHaveBeenCalledWith(
          [
            'metro-file-map: Haste module naming collision: hasteModule',
            '  The following files share their name; please adjust your hasteImpl:',
            `    * ${joinPath('<rootDir>', 'hasteModule.js')}`,
            `    * ${joinPath('<rootDir>', 'aPackage', 'package.json')}`,
            '',
          ].join('\n'),
        );

        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toThrowError(
          new AmbiguousModuleResolutionError(
            p('/root/index.js'),
            new DuplicateHasteCandidatesError(
              'hasteModule',
              Haste.GENERIC_PLATFORM,
              false,
              new Map([
                [p('/root/aPackage/package.json'), Haste.PACKAGE],
                [p('/root/hasteModule.js'), Haste.MODULE],
              ]),
            ),
          ).message,
        );
      });

      test('supports collisions between haste names and global packages if they have different platforms', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.ios.js': '@providesModule hasteModule',
          aPackage: {
            'package.json': JSON.stringify({name: 'hasteModule'}),
            'index.js': '',
          },
        });

        const {resolve, end} = await createResolver(config, 'ios');
        expect(resolve(p('/root/index.js'), dep('hasteModule'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.ios.js'),
        });
        await end();

        resolver = await createResolver(config, 'android');
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/aPackage/index.js'),
        });
      });

      test('resolves duplicated haste names when the filenames have different platforms', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          'hasteModule.ios.js': '@providesModule hasteModule',
        });

        const {resolve, end} = await createResolver(config, 'ios');
        expect(resolve(p('/root/index.js'), dep('hasteModule'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.ios.js'),
        });
        await end();

        resolver = await createResolver(config, 'android');
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.js'),
        });
      });

      test('warns when a filename uses a non-supported platform and there are collisions', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          'hasteModule.invalid.js': '@providesModule hasteModule',
        });

        resolver = await createResolver(config);

        expect(console.warn).toHaveBeenCalledWith(
          [
            'metro-file-map: Haste module naming collision: hasteModule',
            '  The following files share their name; please adjust your hasteImpl:',
            `    * ${joinPath('<rootDir>', 'hasteModule.js')}`,
            `    * ${joinPath('<rootDir>', 'hasteModule.invalid.js')}`,
            '',
          ].join('\n'),
        );
      });

      test('does not resolve haste names in node_modules folders', async () => {
        setMockFileSystem({
          'index.js': mockFileImport("import hasteModule from 'hasteModule';"),
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'hasteModule.js': '@providesModule hasteModule',
            },
          },
        });

        resolver = await createResolver(config);
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toThrowErrorMatchingSnapshot();
      });

      test('does not cause collision with haste modules in node_modules', async () => {
        setMockFileSystem({
          'index.js': '',
          'hasteModule.js': '@providesModule hasteModule',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'hasteModule.js': '@providesModule hasteModule',
            },
          },
        });

        resolver = await createResolver(config);
        expect(
          resolver.resolve(p('/root/index.js'), dep('hasteModule')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/hasteModule.js'),
        });
      });

      test('respects package.json replacements for global (Haste) packages', async () => {
        setMockFileSystem({
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                browser: {hastePackage: './hastePackage-local-override'},
              }),
              'index.js': '',
              './hastePackage-local-override.js': '',
            },
          },
          hastePackage: {
            'package.json': JSON.stringify({
              name: 'hastePackage',
            }),
            'index.js': '',
          },
        });

        resolver = await createResolver(config);

        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('hastePackage'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p(
            '/root/node_modules/aPackage/hastePackage-local-override.js',
          ),
        });
      });

      test('respects package.json replacements for Haste modules', async () => {
        setMockFileSystem({
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({
                name: 'aPackage',
                browser: {hasteModule: './hasteModule-local-override'},
              }),
              'index.js': '',
              './hasteModule-local-override.js': '',
            },
          },
          'hasteModule.js': '@providesModule hasteModule',
        });

        resolver = await createResolver(config);

        expect(
          resolver.resolve(
            p('/root/node_modules/aPackage/index.js'),
            dep('hasteModule'),
          ),
        ).toEqual({
          type: 'sourceFile',
          filePath: p(
            '/root/node_modules/aPackage/hasteModule-local-override.js',
          ),
        });
      });
    });

    describe('extraNodeModules config param', () => {
      test('works when it points to folders or packages', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          providesFoo: {
            'package.json': JSON.stringify({main: 'lib/bar'}),
            lib: {'bar.js': ''},
          },
          providesBar: {'index.js': ''},
        });

        resolver = await createResolver({
          resolver: {
            extraNodeModules: {
              foo: p('/root/providesFoo'),
              bar: p('/root/providesBar'),
            },
          },
        });

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesFoo/lib/bar.js'),
        });
        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesBar/index.js'),
        });
      });

      test('uses extraNodeModules only after checking all possible filesystem locations', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          providesFoo: {
            'package.json': '{}',
            'index.js': '',
          },
          node_modules: {
            foo: {
              'package.json': JSON.stringify({name: 'foo'}),
              lib: {'bar.js': ''},
              'index.js': '',
            },
          },
        });

        resolver = await createResolver({
          resolver: {extraNodeModules: {foo: p('/root/providesFoo')}},
        });

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/index.js'),
        });
        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo/lib/bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/node_modules/foo/lib/bar.js'),
        });
      });

      test('supports scoped `extraNodeModules`', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          providesFoo: {
            'package.json': '{}',
            lib: {'bar.js': ''},
            'index.js': '',
          },
        });

        resolver = await createResolver({
          resolver: {extraNodeModules: {'@foo/bar': p('/root/providesFoo')}},
        });

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('@foo/bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesFoo/index.js'),
        });
        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('@foo/bar/lib/bar')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesFoo/lib/bar.js'),
        });
      });

      test('supports browser mappings in its package.json', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          providesFoo: {
            'package.json': JSON.stringify({
              browser: {'index.js': 'index-client.js'},
            }),
            'index.js': '',
            'index-client.js': '',
          },
        });

        resolver = await createResolver({
          resolver: {extraNodeModules: {foo: p('/root/providesFoo')}},
        });

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesFoo/index-client.js'),
        });
      });

      test('resolves assets', async () => {
        setMockFileSystem({
          folder: {'index.js': ''},
          providesFoo: {'asset.png': ''},
        });

        resolver = await createResolver({
          resolver: {extraNodeModules: {foo: p('/root/providesFoo')}},
        });

        expect(
          resolver.resolve(p('/root/folder/index.js'), dep('foo/asset.png')),
        ).toEqual({
          type: 'sourceFile',
          filePath: p('/root/providesFoo/asset.png'),
        });
      });
    });

    describe('resolveRequest config param', () => {
      let resolveRequest;

      beforeEach(() => {
        resolveRequest = jest.fn().mockReturnValue({
          type: 'sourceFile',
          filePath: p('/root/overridden.js'),
        });
      });

      test('throws a descriptive error if emptyModulePath itself resolves to empty', async () => {
        setMockFileSystem({'index.js': ''});
        resolver = await createResolver({
          resolver: {
            emptyModulePath: 'metro:runtime/modules/empty-module',
            resolveRequest: () => ({type: 'empty'}),
          },
        });

        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('anything')),
        ).toThrow(
          "`resolver.emptyModulePath` ('metro:runtime/modules/empty-module') resolved to an empty module.",
        );
      });

      test('resolves to a virtual module at the given virtual path', async () => {
        setMockFileSystem({'index.js': ''});
        resolveRequest.mockReturnValue({
          type: 'virtualModule',
          virtualPath: p('/root/index.js'),
          source: 'export default 1;',
        });

        resolver = await createResolver({
          resolver: {resolveRequest, unstable_allowVirtualModules: true},
        });

        expect(resolver.resolve(p('/root/index.js'), dep('virtual'))).toEqual({
          type: 'virtualModule',
          filePath: 'virtual:' + p('/root/index.js'),
          source: Buffer.from('export default 1;'),
          sha1: expect.stringMatching(/^[0-9a-f]{40}$/),
        });
      });

      test('accepts the virtual module source as a Buffer, with the same identity as the text', async () => {
        setMockFileSystem({'index.js': ''});
        resolveRequest.mockReturnValue({
          type: 'virtualModule',
          virtualPath: p('/root/index.js'),
          source: 'export default 1;',
        });
        resolver = await createResolver({
          resolver: {resolveRequest, unstable_allowVirtualModules: true},
        });
        const fromText = resolver.resolve(p('/root/index.js'), dep('virtual'));

        resolveRequest.mockReturnValue({
          type: 'virtualModule',
          virtualPath: p('/root/index.js'),
          source: Buffer.from('export default 1;'),
        });
        resolver = await createResolver({
          resolver: {resolveRequest, unstable_allowVirtualModules: true},
        });

        expect(resolver.resolve(p('/root/index.js'), dep('virtual'))).toEqual(
          fromText,
        );
      });

      test('rejects a virtual module with no virtual path, which is not yet supported', async () => {
        setMockFileSystem({'index.js': ''});
        resolveRequest.mockReturnValue({
          type: 'virtualModule',
          virtualPath: null,
          source: 'export default 1;',
        });

        resolver = await createResolver({
          resolver: {resolveRequest, unstable_allowVirtualModules: true},
        });

        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('virtual')),
        ).toThrow(
          'Virtual modules without a virtualPath are not yet supported.',
        );
      });

      test('rejects a virtual module unless virtual modules are allowed', async () => {
        setMockFileSystem({'index.js': ''});
        resolveRequest.mockReturnValue({
          type: 'virtualModule',
          virtualPath: p('/root/index.js'),
          source: 'export default 1;',
        });

        resolver = await createResolver({resolver: {resolveRequest}});

        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('virtual')),
        ).toThrow('`resolver.unstable_allowVirtualModules`');
      });

      test('overrides relative paths', async () => {
        setMockFileSystem({
          'index.js': '',
          myFolder: {'foo.js': ''},
          'overridden.js': '',
        });

        resolver = await createResolver({resolver: {resolveRequest}});

        expect(
          resolver.resolve(p('/root/index.js'), dep('./myFolder/foo')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/overridden.js')});
        expect(resolver.resolve(p('/root/index.js'), dep('./invalid'))).toEqual(
          {
            type: 'sourceFile',
            filePath: p('/root/overridden.js'),
          },
        );
      });

      test('overrides node_modules package resolutions', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          },
          'overridden.js': '',
        });

        resolver = await createResolver({resolver: {resolveRequest}});

        expect(resolver.resolve(p('/root/index.js'), dep('aPackage'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/overridden.js'),
        });
      });

      test('overrides global package resolutions', async () => {
        setMockFileSystem({
          'index.js': '',
          aPackage: {
            'package.json': JSON.stringify({name: 'aPackage'}),
            'index.js': '',
          },
          'overridden.js': '',
        });

        resolver = await createResolver({resolver: {resolveRequest}});

        expect(resolver.resolve(p('/root/index.js'), dep('aPackage'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/overridden.js'),
        });
      });

      test('overrides haste names', async () => {
        setMockFileSystem({
          'index.js': '',
          'aPackage.js': '@providesModule aPackage',
          'overridden.js': '',
        });

        resolver = await createResolver({
          resolver: {
            resolveRequest,
            hasteImplModulePath: path.join(
              __dirname,
              '../__fixtures__/hasteImpl.js',
            ),
          },
        });

        expect(resolver.resolve(p('/root/index.js'), dep('aPackage'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/overridden.js'),
        });
      });

      test('calls resolveRequest with the correct arguments', async () => {
        setMockFileSystem({
          'index.js': '',
          'foo.js': '',
          'overridden.js': '',
        });

        resolver = await createResolver({resolver: {resolveRequest}}, 'ios');

        resolver.resolve(p('/root/index.js'), dep('./foo'));

        const [context, request, platform] = resolveRequest.mock.calls[0];

        expect(context.originModulePath).toEqual(p('/root/index.js'));
        expect(request).toEqual('./foo');
        expect(platform).toEqual('ios');
      });

      test('caches resolutions by origin folder', async () => {
        setMockFileSystem({
          root1: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          root2: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          'target1.js': {},
          'target2.js': {},
        });
        resolver = await createResolver({resolver: {resolveRequest}});

        resolveRequest.mockReturnValue({
          type: 'sourceFile',
          filePath: p('/target1.js'),
        });
        expect(resolver.resolve(p('/root1/dir/a.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target1.js'),
        });
        expect(resolver.resolve(p('/root1/dir/b.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target1.js'),
        });
        expect(resolveRequest).toHaveBeenCalledTimes(1);
        expect(resolver.resolve(p('/root1/fake.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target1.js'),
        });
        expect(resolveRequest).toHaveBeenCalledTimes(2);

        resolveRequest.mockReturnValue({
          type: 'sourceFile',
          filePath: p('/target2.js'),
        });
        expect(resolver.resolve(p('/root2/dir/a.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target2.js'),
        });
        expect(resolver.resolve(p('/root2/dir/b.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target2.js'),
        });
        expect(resolveRequest).toHaveBeenCalledTimes(3);
        expect(resolver.resolve(p('/root2/fake.js'), dep('target'))).toEqual({
          type: 'sourceFile',
          filePath: p('/target2.js'),
        });
        expect(resolveRequest).toHaveBeenCalledTimes(4);
      });

      test('caches resolutions globally if assumeFlatNodeModules=true', async () => {
        setMockFileSystem({
          root1: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          root2: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          'target-always.js': {},
          'target-never.js': {},
        });
        resolver = await createResolver({resolver: {resolveRequest}});

        resolveRequest.mockReturnValue({
          type: 'sourceFile',
          filePath: p('/target-always.js'),
        });
        expect(
          resolver.resolve(p('/root1/dir/a.js'), dep('target'), undefined, {
            assumeFlatNodeModules: true,
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target-always.js')});
        expect(
          resolver.resolve(p('/root1/dir/b.js'), dep('target'), undefined, {
            assumeFlatNodeModules: true,
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target-always.js')});

        resolveRequest.mockReturnValue({
          type: 'sourceFile',
          filePath: p('/target-never.js'),
        });
        expect(
          resolver.resolve(p('/root2/dir/a.js'), dep('target'), undefined, {
            assumeFlatNodeModules: true,
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target-always.js')});
        expect(
          resolver.resolve(p('/root2/dir/b.js'), dep('target'), undefined, {
            assumeFlatNodeModules: true,
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target-always.js')});

        expect(resolveRequest).toHaveBeenCalledTimes(1);
      });

      test('forks the cache by customResolverOptions', async () => {
        setMockFileSystem({
          root1: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          root2: {
            dir: {
              'a.js': '',
              'b.js': '',
            },
          },
          'target1.js': {},
          'target2.js': {},
        });
        resolver = await createResolver({resolver: {resolveRequest}});

        resolveRequest.mockReturnValue({
          type: 'sourceFile',
          filePath: p('/target1.js'),
        });
        expect(
          resolver.resolve(p('/root1/dir/a.js'), dep('target'), {
            dev: true,
            customResolverOptions: {
              foo: 'bar',
              key: 'value',
            },
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target1.js')});
        expect(
          resolver.resolve(p('/root1/dir/b.js'), dep('target'), {
            dev: true,
            customResolverOptions: {
              // NOTE: reverse order from what we passed above
              key: 'value',
              foo: 'bar',
            },
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target1.js')});
        expect(resolveRequest).toHaveBeenCalledTimes(1);

        resolveRequest.mockClear();
        expect(
          resolver.resolve(p('/root1/dir/b.js'), dep('target'), {
            dev: true,
            customResolverOptions: {
              // NOTE: only a subset of the options passed above
              foo: 'bar',
            },
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target1.js')});
        expect(resolveRequest).toHaveBeenCalledTimes(1);

        resolveRequest.mockClear();
        expect(
          resolver.resolve(p('/root1/dir/b.js'), dep('target'), {
            dev: true,
            customResolverOptions: {
              something: 'else',
            },
          }),
        ).toEqual({type: 'sourceFile', filePath: p('/target1.js')});
        expect(resolveRequest).toHaveBeenCalledTimes(1);
      });
    });

    describe('unstable_incrementalResolution', () => {
      const incremental: InputConfigT = {
        resolver: {unstable_incrementalResolution: true},
      };
      // Canonical paths: root-relative, with system separators.
      const canonical = (...posixPaths: Array<string>) =>
        new Set(posixPaths.map(posixPath => joinPath(...posixPath.split('/'))));

      test('resolutions are given without what they observed', async () => {
        setMockFileSystem({'index.js': '', 'a.js': ''});
        resolver = await createResolver(incremental, 'ios');
        expect(resolver.resolve(p('/root/index.js'), dep('./a'))).toEqual({
          type: 'sourceFile',
          filePath: p('/root/a.js'),
        });
      });

      test('records every candidate probed for a relative import', async () => {
        setMockFileSystem({'index.js': '', 'a.js': ''});
        resolver = await createResolver(incremental, 'ios');
        expect(resolver.observe(p('/root/index.js'), dep('./a'))).toEqual({
          resolution: {type: 'sourceFile', filePath: p('/root/a.js')},
          observations: {
            // A more specific candidate appearing changes the result
            existence: canonical(
              'a',
              'a.ios.js',
              'a.native.js',
              'a.js',
              'package.json',
              '../package.json',
            ),
            content: new Set(),
            haste: null,
          },
        });
      });

      test('records each level probed for a package', async () => {
        setMockFileSystem({
          deep: {dir: {'index.js': ''}},
          node_modules: {
            pkg: {
              'package.json': JSON.stringify({name: 'pkg', main: 'main.js'}),
              'main.js': '',
            },
          },
        });
        resolver = await createResolver(incremental, 'ios');
        expect(
          resolver.observe(p('/root/deep/dir/index.js'), dep('pkg')),
        ).toEqual({
          resolution: {
            type: 'sourceFile',
            filePath: p('/root/node_modules/pkg/main.js'),
          },
          observations: {
            existence: canonical(
              // The closest package to the origin
              'deep/dir/index.js',
              'deep/dir/package.json',
              'deep/package.json',
              'package.json',
              '../package.json',
              // Each node_modules on the way up, recorded once
              'deep/dir/node_modules',
              'deep/node_modules',
              'node_modules',
              // The package scope of the files directly in node_modules
              'node_modules/package.json',
              // A file is preferred to a package of the same name
              'node_modules/pkg.ios.js',
              'node_modules/pkg.native.js',
              'node_modules/pkg.js',
              'node_modules/pkg.ios.json',
              'node_modules/pkg.native.json',
              'node_modules/pkg.json',
              'node_modules/pkg',
              'node_modules/pkg/package.json',
              'node_modules/pkg/main.js',
            ),
            // The package's manifest
            content: canonical('node_modules/pkg/package.json'),
            haste: null,
          },
        });
      });

      test('records a traversed symlink as content, and lookups by real path', async () => {
        setMockFileSystem({'index.js': '', 'other.js': '', real: {'x.js': ''}});
        fs.symlinkSync(p('/root/real'), p('/root/link'));
        resolver = await createResolver(incremental, 'ios');
        const expected = {
          resolution: {type: 'sourceFile', filePath: p('/root/real/x.js')},
          observations: {
            existence: canonical(
              'real/x',
              'real/x.ios.js',
              'real/x.native.js',
              'real/x.js',
              'real/package.json',
              'package.json',
              '../package.json',
            ),
            // Retargeting the link changes what every path through it means
            content: canonical('link'),
            haste: null,
          },
        };
        expect(resolver.observe(p('/root/index.js'), dep('./link/x'))).toEqual(
          expected,
        );
        // Lookups remembered from another resolution are recorded in full
        expect(resolver.observe(p('/root/other.js'), dep('./link/x'))).toEqual(
          expected,
        );
      });

      test('records every asset variant probed', async () => {
        setMockFileSystem({
          'index.js': '',
          'asset.png': '',
          'asset@2x.png': '',
        });
        resolver = await createResolver(incremental, 'ios');
        expect(
          resolver.observe(p('/root/index.js'), dep('./asset.png'))
            .observations,
        ).toEqual({
          existence: canonical(
            'asset.png',
            'asset@1x.png',
            'asset@1.5x.png',
            'asset@2x.png',
            'asset@3x.png',
            'asset@4x.png',
            'package.json',
            '../package.json',
          ),
          content: new Set(),
          haste: null,
        });
      });

      test('a resolution landing on the empty module includes what resolving the empty module observed', async () => {
        setMockFileSystem({
          'empty.js': '',
          withBrowser: {
            'package.json': JSON.stringify({
              name: 'with-browser',
              browser: {'./gone.js': false},
            }),
            'index.js': '',
            'gone.js': '',
          },
        });
        resolver = await createResolver(
          {
            resolver: {
              emptyModulePath: p('/root/empty.js'),
              unstable_incrementalResolution: true,
            },
          },
          'ios',
        );
        expect(
          resolver.observe(p('/root/withBrowser/index.js'), dep('./gone')),
        ).toEqual({
          resolution: {type: 'sourceFile', filePath: p('/root/empty.js')},
          observations: {
            existence: canonical(
              // What led to the empty module
              'withBrowser/gone',
              'withBrowser/package.json',
              // What resolving the empty module observed
              'empty.js',
              'package.json',
              '../package.json',
            ),
            // The closest package's manifest, read for its `browser` map
            content: canonical('withBrowser/package.json'),
            haste: null,
          },
        });
      });

      describe('a custom resolver reading manifests', () => {
        const files = {
          'index.js': '',
          'a.js': '',
          included: {'package.json': JSON.stringify({name: 'included'})},
          excluded: {'package.json': JSON.stringify({name: 'excluded'})},
        };
        const config = (
          read: Array<?string>,
          unstable_incrementalResolution: boolean,
        ): InputConfigT => ({
          resolver: {
            blockList: [/excluded/],
            unstable_incrementalResolution,
            resolveRequest: (context, moduleName, platform) => {
              // Through `map`, so each call also gets an index and the array
              read.push(
                ...['included', 'excluded']
                  .map(name => p(`/root/${name}/package.json`))
                  .map(context.getPackage)
                  .map(pkg => pkg?.name),
              );
              return context.resolveRequest(context, moduleName, platform);
            },
          },
        });

        test('reads through the file map, and observes what it read', async () => {
          setMockFileSystem(files);
          const read: Array<?string> = [];
          resolver = await createResolver(config(read, true), 'ios');
          const {observations} = resolver.observe(
            p('/root/index.js'),
            dep('./a'),
          );
          // The blocklisted manifest is missing, and recorded as such
          expect(read).toEqual(['included', undefined]);
          expect(observations.content).toEqual(
            canonical('included/package.json'),
          );
          expect(observations.existence).toContain('excluded');
        });

        test('reads any manifest from disk without the flag', async () => {
          setMockFileSystem(files);
          const read: Array<?string> = [];
          resolver = await createResolver(config(read, false), 'ios');
          resolver.resolve(p('/root/index.js'), dep('./a'));
          expect(read).toEqual(['included', 'excluded']);
        });

        test.each([[false], [true]])(
          'can look paths up through `map` (incremental: %p)',
          async unstable_incrementalResolution => {
            setMockFileSystem(files);
            const found: Array<unknown> = [];
            resolver = await createResolver(
              {
                resolver: {
                  blockList: [/excluded/],
                  unstable_incrementalResolution,
                  resolveRequest: (context, moduleName, platform) => {
                    const paths = ['included', 'excluded'].map(name =>
                      p(`/root/${name}/package.json`),
                    );
                    found.push(
                      ...paths.map(context.fileSystemLookup).map(r => r.exists),
                      ...paths
                        .map(context.getPackageForModule)
                        .map(pkg => pkg?.packageRelativePath),
                    );
                    return context.resolveRequest(
                      context,
                      moduleName,
                      platform,
                    );
                  },
                },
              },
              'ios',
            );
            resolver.resolve(p('/root/index.js'), dep('./a'));
            expect(found).toEqual([true, false, 'package.json', undefined]);
          },
        );
      });

      describe('Haste names', () => {
        const withHaste: InputConfigT = {
          resolver: {
            hasteImplModulePath: path.join(
              __dirname,
              '../__fixtures__/hasteImpl.js',
            ),
            unstable_incrementalResolution: true,
          },
        };

        test('are not observed when no file can be given one', async () => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {pkg: {'index.js': ''}},
          });
          resolver = await createResolver(incremental, 'ios');
          // Bare specifiers go to the Haste map, which stays empty
          expect(
            resolver.observe(p('/root/index.js'), dep('pkg')).observations
              .haste,
          ).toBe(null);
        });

        test('includes names a custom resolver consulted for the empty module', async () => {
          setMockFileSystem({'index.js': '', 'empty.js': ''});
          resolver = await createResolver(
            {
              resolver: {
                ...withHaste.resolver,
                emptyModulePath: p('/root/empty.js'),
                resolveRequest: (context, moduleName, platform) => {
                  if (moduleName === './gone') {
                    return {type: 'empty'};
                  }
                  if (moduleName === p('/root/empty.js')) {
                    context.resolveHasteModule('EmptyOverride');
                  }
                  return context.resolveRequest(context, moduleName, platform);
                },
              },
            },
            'ios',
          );
          expect(
            resolver.observe(p('/root/index.js'), dep('./gone')).observations
              .haste,
          ).toEqual(new Set(['EmptyOverride']));
        });

        test('records a name that is found', async () => {
          setMockFileSystem({
            'index.js': '',
            'hasteModule.js': '@providesModule hasteModule',
          });
          resolver = await createResolver(withHaste, 'ios');
          const {resolution, observations} = resolver.observe(
            p('/root/index.js'),
            dep('hasteModule'),
          );
          expect(resolution.filePath).toBe(p('/root/hasteModule.js'));
          expect(observations.haste).toEqual(new Set(['hasteModule']));
        });

        test('records a name that is not found, since it may appear later', async () => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {pkg: {'index.js': ''}},
          });
          resolver = await createResolver(withHaste, 'ios');
          const {resolution, observations} = resolver.observe(
            p('/root/index.js'),
            dep('pkg'),
          );
          expect(resolution.filePath).toBe(
            p('/root/node_modules/pkg/index.js'),
          );
          expect(observations.haste).toEqual(new Set(['pkg']));
        });

        test('records only the package name of a deep import', async () => {
          setMockFileSystem({
            'index.js': '',
            node_modules: {pkg: {lib: {'thing.js': ''}}},
          });
          resolver = await createResolver(withHaste, 'ios');
          expect(
            resolver.observe(p('/root/index.js'), dep('pkg/lib/thing'))
              .observations.haste,
          ).toEqual(new Set(['pkg']));
        });

        test('records nothing for a relative import, which does not consult Haste', async () => {
          setMockFileSystem({'index.js': '', 'a.js': ''});
          resolver = await createResolver(withHaste, 'ios');
          expect(
            resolver.observe(p('/root/index.js'), dep('./a')).observations
              .haste,
          ).toBe(null);
        });

        test('records a global package name', async () => {
          setMockFileSystem({
            'index.js': '',
            aPackage: {
              'package.json': JSON.stringify({name: 'aPackage'}),
              'index.js': '',
            },
          });
          resolver = await createResolver(
            {
              resolver: {
                enableGlobalPackages: true,
                unstable_incrementalResolution: true,
              },
            },
            'ios',
          );
          const {resolution, observations} = resolver.observe(
            p('/root/index.js'),
            dep('aPackage'),
          );
          expect(resolution.filePath).toBe(p('/root/aPackage/index.js'));
          expect(observations.haste).toEqual(new Set(['aPackage']));
        });
      });
    });

    describe('observations of failed resolutions', () => {
      // Observed paths are canonical: relative to the root, with system
      // separators. Each maps to what the file map held: 'f' for a file, 'd'
      // for a directory, 'l' for a symlink, null for nothing.
      const existence = (entries: {
        [posixPath: string]: 'f' | 'd' | 'l' | null,
      }) =>
        new Map(
          Object.entries(entries).map(([posixPath, type]) => [
            joinPath(...posixPath.split('/')),
            type,
          ]),
        );

      // `./missing` from `/root/index.js`, with no other files
      const missingRelativeObservations = {
        rootDir: p('/root'),
        existence: existence({
          // A directory of that name, with no package.json or index
          missing: null,
          // The closest package to the origin
          'package.json': null,
          // Each source extension, for each platform
          'missing.ios.js': null,
          'missing.native.js': null,
          'missing.js': null,
          'missing.ios.json': null,
          'missing.native.json': null,
          'missing.json': null,
        }),
        content: new Map<string, 'f' | 'd' | 'l' | null>(),
        haste: null,
      };

      function resolveError(
        from: string,
        dependency: TransformResultDependency,
      ) {
        try {
          resolver.resolve(from, dependency);
        } catch (error) {
          if (error.type === 'UnableToResolveError') {
            return error;
          }
          throw error;
        }
        throw new Error('Expected resolution to fail');
      }

      // Counts resolutions, including replays, by wrapping the default resolver.
      const countingResolveRequest = () =>
        jest.fn<Parameters<CustomResolver>, Resolution>(
          (context, moduleName, platform) =>
            context.resolveRequest(context, moduleName, platform),
        );

      test('a failed relative import carries what a replay observed', async () => {
        setMockFileSystem({'index.js': ''});
        const resolveRequest = countingResolveRequest();
        resolver = await createResolver({resolver: {resolveRequest}}, 'ios');
        const error = resolveError(p('/root/index.js'), dep('./missing'));
        expect(resolveRequest).toHaveBeenCalledTimes(2);
        expect(error.observations).toEqual(missingRelativeObservations);
      });

      test('a failed package import carries what a replay observed', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {other: {'index.js': ''}},
        });
        resolver = await createResolver({}, 'ios');
        expect(
          resolveError(p('/root/index.js'), dep('missing-pkg')).observations,
        ).toEqual({
          rootDir: p('/root'),
          existence: existence({
            // The closest package to the origin, searched for from the origin
            // file
            'index.js': 'f',
            'package.json': null,
            // Each node_modules on the way up. One outside the project is
            // missing, which is one entry for every package beneath it.
            node_modules: 'd',
            // The package scope of the files directly in node_modules
            'node_modules/package.json': null,
            'node_modules/missing-pkg': null,
            'node_modules/missing-pkg.ios.js': null,
            'node_modules/missing-pkg.native.js': null,
            'node_modules/missing-pkg.js': null,
            'node_modules/missing-pkg.ios.json': null,
            'node_modules/missing-pkg.native.json': null,
            'node_modules/missing-pkg.json': null,
            '../node_modules': null,
          }),
          content: new Map(),
          haste: null,
        });
      });

      test('with unstable_incrementalResolution, the first attempt is not replayed', async () => {
        setMockFileSystem({'index.js': ''});
        const resolveRequest = countingResolveRequest();
        resolver = await createResolver(
          {resolver: {resolveRequest, unstable_incrementalResolution: true}},
          'ios',
        );
        const error = resolveError(p('/root/index.js'), dep('./missing'));
        expect(resolveRequest).toHaveBeenCalledTimes(1);
        expect(error.observations).toEqual(missingRelativeObservations);
      });

      test('a symlink traversed by a failed resolution is described as one', async () => {
        setMockFileSystem({
          'index.js': '',
          'package.json': JSON.stringify({name: 'root'}),
          store: {lib: {'index.js': ''}},
        });
        fs.symlinkSync(p('/root/store/lib'), p('/root/lib'));
        resolver = await createResolver({}, 'ios');
        const observations = resolveError(
          p('/root/index.js'),
          dep('./lib/missing'),
        ).observations;
        expect(observations?.content).toEqual(new Map([['lib', 'l']]));
      });

      test('a symlink cycle is described as a symlink where the lookup stopped', async () => {
        setMockFileSystem({'index.js': ''});
        fs.symlinkSync(p('/root/b'), p('/root/a'));
        fs.symlinkSync(p('/root/a'), p('/root/b'));
        resolver = await createResolver({}, 'ios');
        const observations = resolveError(
          p('/root/index.js'),
          dep('./a'),
        ).observations;
        expect(observations?.existence.get('b')).toBe('l');
        expect(observations?.content).toEqual(
          new Map([
            ['a', 'l'],
            ['b', 'l'],
          ]),
        );
      });

      test('an optional dependency is not replayed', async () => {
        setMockFileSystem({'index.js': ''});
        const resolveRequest = countingResolveRequest();
        resolver = await createResolver({resolver: {resolveRequest}}, 'ios');
        const optional = dep('./missing');
        const error = resolveError(p('/root/index.js'), {
          ...optional,
          data: {...optional.data, isOptional: true},
        });
        expect(resolveRequest).toHaveBeenCalledTimes(1);
        expect(error.observations).toBeNull();
      });

      test('a replay that succeeds is reported, and the original failure is thrown', async () => {
        setMockFileSystem({'index.js': '', 'a.js': ''});
        let calls = 0;
        const update = jest.fn();
        resolver = await createResolver(
          {
            reporter: {update},
            resolver: {
              // Fails the first time only, as if reading state it does not
              // observe through the context.
              resolveRequest: (context, moduleName, platform) =>
                context.resolveRequest(
                  context,
                  calls++ === 0 ? './missing' : './a',
                  platform,
                ),
            },
          },
          'ios',
        );
        const error = resolveError(p('/root/index.js'), dep('./a'));
        expect(error.observations).toBeNull();
        expect(update).toHaveBeenCalledWith({
          type: 'resolver_warning',
          message: expect.stringContaining('succeeded on a retry'),
        });
      });

      test('a warning from a failed resolution is not repeated by the replay', async () => {
        setMockFileSystem({
          'index.js': '',
          node_modules: {
            pkg: {
              'package.json': JSON.stringify({
                name: 'pkg',
                exports: {'.': './index.js'},
              }),
              'index.js': '',
            },
          },
        });
        const update = jest.fn();
        resolver = await createResolver({reporter: {update}}, 'ios');
        resolveError(p('/root/index.js'), dep('pkg/private'));
        expect(
          update.mock.calls.filter(([{type}]) => type === 'resolver_warning'),
        ).toEqual([
          [
            {
              type: 'resolver_warning',
              message: expect.stringContaining(joinPath('pkg', 'private')),
            },
          ],
        ]);
      });

      if (osPlatform === 'win32') {
        test('a file on another drive is described', async () => {
          const createModuleResolver =
            require('../../node-haste/DependencyGraph/createModuleResolver').default;
          const {PackageCache} = require('../../node-haste/PackageCache');
          const TreeFS = require('metro-file-map/private/lib/TreeFS').default;
          const canonicalPath = '..\\..\\..\\D:\\store\\a.js';
          const moduleResolver = createModuleResolver({
            config: mergeConfig(
              await getDefaultConfig('C:\\some\\root'),
              defaultConfig,
              {projectRoot: 'C:\\some\\root'},
            ),
            fileSystem: new TreeFS({
              rootDir: 'C:\\some\\root',
              files: new Map([[canonicalPath, [1, 1, 0, null, 0, null]]]),
              processFile: () => {
                throw new Error('Not implemented');
              },
            }),
            hasteMap: null,
            packageCache: new PackageCache({getClosestPackage: () => null}),
          });
          let error;
          try {
            moduleResolver.resolveDependency(
              'D:\\store\\b.js',
              dep('./a.js/missing'),
              false,
              null,
              {dev: true},
            );
          } catch (e) {
            error = e;
          }
          expect(error?.observations?.existence.get(canonicalPath)).toBe('f');
        });
      }
    });

    describe('schemeResolvers', () => {
      test('config schemeResolvers are applied to scheme-prefixed specifiers', async () => {
        setMockFileSystem({'index.js': '', 'a.js': ''});

        resolver = await createResolver({
          resolver: {
            schemeResolvers: {
              'my-scheme': (context, specifier, platform) =>
                context.resolveRequest(context, './a', platform),
            },
          },
        });

        expect(
          resolver.resolve(p('/root/index.js'), dep('my-scheme:anything')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/a.js')});
        // The built-in is still registered.
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('metro:not-a-thing')),
        ).toThrow(/Unsupported 'metro:' pathname/);
      });

      test('registers built-in scheme resolvers without any configuration', async () => {
        setMockFileSystem({'index.js': ''});

        resolver = await createResolver();

        // `metro:` is registered by Metro when it builds the resolution
        // context, not via metro-config's defaults. An unsupported `metro:`
        // pathname therefore surfaces the built-in resolver's own error
        // rather than a generic resolution failure.
        expect(() =>
          resolver.resolve(p('/root/index.js'), dep('metro:not-a-thing')),
        ).toThrow(/Unsupported 'metro:' pathname/);
      });

      test('config schemeResolvers override a built-in for the same scheme', async () => {
        setMockFileSystem({'index.js': '', 'a.js': ''});

        resolver = await createResolver({
          resolver: {
            schemeResolvers: {
              metro: (context, specifier, platform) =>
                context.resolveRequest(context, './a', platform),
            },
          },
        });

        // Would throw "Unsupported 'metro:' pathname" if the built-in were
        // still registered for this scheme.
        expect(
          resolver.resolve(p('/root/index.js'), dep('metro:not-a-thing')),
        ).toEqual({type: 'sourceFile', filePath: p('/root/a.js')});
      });
    });
  });
});
