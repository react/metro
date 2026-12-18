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

import type {GraphRevision} from '../../IncrementalBundler';
import type {ChangeEvent} from 'metro-file-map';
import type {CustomResolver} from 'metro-resolver';

import IncrementalBundler from '../../IncrementalBundler';
import {deriveVirtualModulePath} from '../../lib/modulePath';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nullthrows from 'nullthrows';

const Metro = require('../../..');
const {mergeConfig} = require('metro-config');

jest.useRealTimers();
jest.setTimeout(60 * 1000);

const transformOptions = {
  dev: true,
  minify: false,
  platform: 'ios',
  type: 'module',
  unstable_transformProfile: 'default',
} as const;

describe('watch mode with unstable_incrementalResolution', () => {
  let tmpDir: string;
  let projectRoot: string;
  let bundler: IncrementalBundler;
  let revision: GraphRevision;

  const write = (relativePath: string, content: string) => {
    const filePath = path.join(projectRoot, relativePath);
    fs.mkdirSync(path.dirname(filePath), {recursive: true});
    fs.writeFileSync(filePath, content);
  };

  async function build(
    files: {[relativePath: string]: string},
    entry: string,
    resolverConfig: Readonly<{
      hasteImplModulePath?: string,
      resolveRequest?: CustomResolver,
      unstable_allowVirtualModules?: boolean,
      unstable_enablePackageExports?: boolean,
    }> = {},
    {
      allowRequireContext = false,
      lazy = false,
    }: Readonly<{allowRequireContext?: boolean, lazy?: boolean}> = {},
  ) {
    for (const [relativePath, content] of Object.entries(files)) {
      write(relativePath, content);
    }
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const config = mergeConfig(baseConfig, {
      projectRoot,
      fileMapCacheDirectory: tmpDir,
      watchFolders: [projectRoot],
      resolver: {...resolverConfig, unstable_incrementalResolution: true},
      serializer: {getPolyfills: (): ReadonlyArray<string> => []},
      transformer: {unstable_allowRequireContext: allowRequireContext},
    });
    bundler = new IncrementalBundler(config, {watch: true});
    ({revision} = await bundler.initializeGraph(
      path.join(projectRoot, entry),
      transformOptions,
      {dev: true},
      {onProgress: null, shallow: false, lazy},
    ));
  }

  // Runs `mutate`, waits for the file map to report a change to each of
  // `relativePaths`, and returns the graph's next delta.
  async function update(
    relativePaths: ReadonlyArray<string>,
    mutate: () => void,
  ) {
    const watcher = bundler.getBundler().getWatcher();
    const pending = new Set(relativePaths.map(p => path.normalize(p)));
    const changed = new Promise<void>(resolve => {
      const onChange = ({changes}: ChangeEvent) => {
        for (const [changedPath] of [
          ...changes.addedFiles,
          ...changes.modifiedFiles,
          ...changes.removedFiles,
        ]) {
          pending.delete(changedPath);
        }
        if (pending.size === 0) {
          watcher.removeListener('change', onChange);
          resolve();
        }
      };
      watcher.on('change', onChange);
    });
    mutate();
    await changed;
    const result = await bundler.updateGraph(revision, false);
    revision = result.revision;
    return result.delta;
  }

  const change = (relativePath: string, content: string) =>
    update([relativePath], () => write(relativePath, content));

  const remove = (relativePath: string) =>
    update([relativePath], () =>
      fs.rmSync(path.join(projectRoot, relativePath)),
    );

  const modulePaths = (modules: Iterable<string>) =>
    [...modules].map(p => path.relative(projectRoot, p)).sort();

  beforeEach(() => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'metro-incremental-')),
    );
    projectRoot = path.join(tmpDir, 'project');
    fs.mkdirSync(projectRoot);
  });

  afterEach(async () => {
    await bundler?.end();
    fs.rmSync(tmpDir, {recursive: true, force: true});
  });

  test('a new platform-specific file replaces the one resolved', async () => {
    await build(
      {
        'index.js': "module.exports = require('./foo');",
        'foo.js': "module.exports = 'foo';",
      },
      'index.js',
    );

    const delta = await change('foo.ios.js', "module.exports = 'foo.ios';");

    expect(modulePaths(delta.added.keys())).toEqual(['foo.ios.js']);
    expect(modulePaths(delta.deleted)).toEqual(['foo.js']);
    expect(modulePaths(delta.modified.keys())).toEqual(['index.js']);
  });

  test('a missing optional dependency appears', async () => {
    await build(
      {'index.js': "try { require('./optional'); } catch {}"},
      'index.js',
    );

    const delta = await change('optional.js', "module.exports = 'optional';");

    expect(modulePaths(delta.added.keys())).toEqual(['optional.js']);
  });

  test('a nearer package is installed', async () => {
    await build(
      {
        'app/index.js': "module.exports = require('pkg');",
        'node_modules/pkg/index.js': "module.exports = 'hoisted';",
      },
      'app/index.js',
    );

    const delta = await change(
      'app/node_modules/pkg/index.js',
      "module.exports = 'nested';",
    );

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('app', 'node_modules', 'pkg', 'index.js'),
    ]);
    expect(modulePaths(delta.deleted)).toEqual([
      path.join('node_modules', 'pkg', 'index.js'),
    ]);
  });

  test('a Haste module takes a name from a package', async () => {
    const hasteImplModulePath = path.join(tmpDir, 'hasteImpl.js');
    fs.writeFileSync(
      hasteImplModulePath,
      `const path = require('path');
module.exports = {
  getCacheKey: () => 'haste',
  getHasteName: filePath =>
    path.basename(path.dirname(filePath)) === 'haste'
      ? path.basename(filePath, '.js')
      : null,
};
`,
    );
    await build(
      {
        'index.js': "module.exports = require('Foo');",
        'node_modules/Foo/index.js': "module.exports = 'package';",
      },
      'index.js',
      {hasteImplModulePath},
    );

    const delta = await change('haste/Foo.js', "module.exports = 'haste';");

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('haste', 'Foo.js'),
    ]);
    expect(modulePaths(delta.deleted)).toEqual([
      path.join('node_modules', 'Foo', 'index.js'),
    ]);
  });

  test('a retargeted symlink revisits only the modules whose resolutions traversed it', async () => {
    const {origins, resolveRequest} = countingResolver();
    write('index.js', "require('./a'); module.exports = require('pkg');");
    write('a.js', "module.exports = require('./b');");
    write('b.js', "module.exports = 'b';");
    write('packages/one/index.js', "module.exports = 'one';");
    write('packages/two/index.js', "module.exports = 'two';");
    fs.mkdirSync(path.join(projectRoot, 'node_modules'));
    const link = path.join(projectRoot, 'node_modules', 'pkg');
    fs.symlinkSync(path.join('..', 'packages', 'one'), link, 'junction');
    await build({}, 'index.js', {resolveRequest});
    origins.length = 0;

    const delta = await update([path.join('node_modules', 'pkg')], () => {
      fs.unlinkSync(link);
      fs.symlinkSync(path.join('..', 'packages', 'two'), link, 'junction');
    });

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('packages', 'two', 'index.js'),
    ]);
    expect(origins).toEqual(['index.js', 'index.js']);
  });

  test('a retargeted symlink revisits an entry point reached through it', async () => {
    write('appA/index.js', "module.exports = 'A';");
    write('appB/index.js', "module.exports = 'B';");
    const link = path.join(projectRoot, 'app');
    fs.symlinkSync('appA', link, 'junction');
    // An entry point with no dependencies, so no resolution traverses the link
    await build({}, path.join('app', 'index.js'));

    const delta = await update(['app'], () => {
      fs.unlinkSync(link);
      fs.symlinkSync('appB', link, 'junction');
    });

    // Modified, i.e. its output changed
    expect(modulePaths(delta.modified.keys())).toEqual([
      path.join('app', 'index.js'),
    ]);
  });

  test('a retargeted symlink revisits a module reached through it without a resolution traversing it', async () => {
    write('index.js', "module.exports = require('./a');");
    write('a.js', "module.exports = require('pkg');");
    write('packages/one/index.js', "module.exports = 'one';");
    write('packages/two/index.js', "module.exports = 'two';");
    fs.mkdirSync(path.join(projectRoot, 'node_modules'));
    const link = path.join(projectRoot, 'node_modules', 'pkg');
    fs.symlinkSync(path.join('..', 'packages', 'one'), link, 'junction');
    // A path through the symlink, as given, which no lookup records
    const resolveRequest: CustomResolver = (context, moduleName, platform) =>
      moduleName === 'pkg'
        ? {type: 'sourceFile', filePath: path.join(link, 'index.js')}
        : context.resolveRequest(context, moduleName, platform);
    await build({}, 'index.js', {resolveRequest});

    const delta = await update([path.join('node_modules', 'pkg')], () => {
      fs.unlinkSync(link);
      fs.symlinkSync(path.join('..', 'packages', 'two'), link, 'junction');
    });

    const modified = delta.modified.get(path.join(link, 'index.js'));
    expect(modified?.getSource().toString()).toContain("'two'");
  });

  test('a symlink that replaces a directory revisits the modules whose resolutions missed beneath it', async () => {
    // The importer isn't the entry point, which every symlink change revisits.
    await build(
      {
        'index.js': "module.exports = require('./src/app');",
        'src/app.js': "module.exports = require('@s/foo');",
        'src/node_modules/bar/index.js': "module.exports = 'bar';",
        'node_modules/@s/foo/index.js': "module.exports = 'hoisted';",
        'other/@s/foo/index.js': "module.exports = 'linked';",
      },
      'index.js',
    );
    const nodeModules = path.join(projectRoot, 'src', 'node_modules');

    const delta = await update([path.join('src', 'node_modules')], () => {
      fs.rmSync(nodeModules, {recursive: true});
      fs.symlinkSync(path.join('..', 'other'), nodeModules, 'junction');
    });

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('other', '@s', 'foo', 'index.js'),
    ]);
  });

  test('a symlink added to a require.context directory adds the files it links', async () => {
    await build(
      {
        'index.js':
          "module.exports = require.context('./dir', true, /\\.js$/);",
        'dir/a.js': "module.exports = 'a';",
        'other/b.js': "module.exports = 'b';",
      },
      'index.js',
      {},
      {allowRequireContext: true},
    );

    const delta = await update([path.join('dir', 'linked')], () =>
      fs.symlinkSync(
        path.join('..', 'other'),
        path.join(projectRoot, 'dir', 'linked'),
        'junction',
      ),
    );

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('other', 'b.js'),
    ]);
  });

  describe('a virtual module generated from the files a resolver finds', () => {
    const barrelPath = () => path.join(projectRoot, 'barrel.js');

    // Answers `test:barrel` with a virtual module that imports each of
    // `dir/{a,b,c}.js` that exists, with `importStatement`.
    const barrelResolver =
      (
        importStatement: (name: string) => string = name =>
          `require('./dir/${name}');`,
      ): CustomResolver =>
      (context, moduleName, platform) => {
        if (moduleName !== 'test:barrel') {
          return context.resolveRequest(context, moduleName, platform);
        }
        return {
          type: 'virtualModule',
          virtualPath: barrelPath(),
          source: ['a', 'b', 'c']
            .filter(
              name =>
                context.fileSystemLookup(
                  path.join(projectRoot, 'dir', name + '.js'),
                ).exists,
            )
            .map(importStatement)
            .join('\n'),
        };
      };

    const sourceOf = (virtualPath: string) =>
      nullthrows(
        revision.graph.dependencies.get(deriveVirtualModulePath(virtualPath)),
      )
        .getSource()
        .toString();

    test('deleting a file it imports revisits its importer, which resolves a new source', async () => {
      // index ──▶ barrel (virtual) ──▶ dir/a, dir/b
      await build(
        {'index.js': "require('test:barrel');", 'dir/a.js': '', 'dir/b.js': ''},
        'index.js',
        {resolveRequest: barrelResolver(), unstable_allowVirtualModules: true},
      );

      const delta = await remove('dir/b.js');

      expect(sourceOf(barrelPath())).toBe("require('./dir/a');");
      expect(modulePaths(delta.deleted)).toEqual([path.join('dir', 'b.js')]);
    });

    test('deleting a file it imports revisits every importer', async () => {
      // index ──▶ foo ──▶ barrel (virtual) ──▶ dir/a, dir/b
      //   └─────▶ bar ──────▲
      await build(
        {
          'index.js': "require('./foo'); require('./bar');",
          'foo.js': "require('test:barrel');",
          'bar.js': "require('test:barrel');",
          'dir/a.js': '',
          'dir/b.js': '',
        },
        'index.js',
        {resolveRequest: barrelResolver(), unstable_allowVirtualModules: true},
      );

      // foo stops importing the barrel in the same build, so only bar can
      // supply its new source.
      await update(['foo.js', 'dir/b.js'], () => {
        write('foo.js', '');
        fs.rmSync(path.join(projectRoot, 'dir', 'b.js'));
      });

      expect(sourceOf(barrelPath())).toBe("require('./dir/a');");
    });

    test('deleting a file it imports asynchronously in a lazy graph revisits its importer', async () => {
      // index ──▶ barrel (virtual) ┈import()┈▶ dir/a, dir/b
      await build(
        {'index.js': "require('test:barrel');", 'dir/a.js': '', 'dir/b.js': ''},
        'index.js',
        {
          resolveRequest: barrelResolver(name => `import('./dir/${name}');`),
          unstable_allowVirtualModules: true,
        },
        {lazy: true},
      );

      await remove('dir/b.js');

      expect(sourceOf(barrelPath())).toBe("import('./dir/a');");
    });

    test('deleting a file a nested virtual module imports revisits the importers of both', async () => {
      // index ──▶ outer (virtual) ──▶ inner (virtual) ──▶ dir/a
      // The outer module imports the inner one only while that imports a file.
      const innerPath = () => path.join(projectRoot, 'inner.js');
      const resolveRequest: CustomResolver = (
        context,
        moduleName,
        platform,
      ) => {
        const hasFile = () =>
          context.fileSystemLookup(path.join(projectRoot, 'dir', 'a.js'))
            .exists;
        switch (moduleName) {
          case 'test:outer':
            return {
              type: 'virtualModule',
              virtualPath: path.join(projectRoot, 'outer.js'),
              source: hasFile() ? "require('test:inner');" : '',
            };
          case 'test:inner':
            return {
              type: 'virtualModule',
              virtualPath: innerPath(),
              source: hasFile() ? "require('./dir/a');" : '',
            };
          default:
            return context.resolveRequest(context, moduleName, platform);
        }
      };
      await build(
        {'index.js': "require('test:outer');", 'dir/a.js': ''},
        'index.js',
        {resolveRequest, unstable_allowVirtualModules: true},
      );

      const delta = await remove('dir/a.js');

      expect(sourceOf(path.join(projectRoot, 'outer.js'))).toBe('');
      expect([...delta.deleted].sort()).toEqual([
        path.join(projectRoot, 'dir', 'a.js'),
        deriveVirtualModulePath(innerPath()),
      ]);
    });

    describe.each([
      ['a lazy', "import('test:barrel');", {lazy: true}],
      ['a weak', "require.resolveWeak('test:barrel');", {lazy: false}],
    ])('resolved by %s dependency', (_, unheldImport, graphOptions) => {
      test('its new source reaches the module another importer holds', async () => {
        // index ──▶ foo ──▶ barrel (virtual) ──▶ dir/a, then dir/c
        //   └─────▶ bar ┈┈┈┈┈┈▲
        await build(
          {
            'index.js': "require('./foo'); require('./bar');",
            'foo.js': "require('test:barrel');",
            'bar.js': unheldImport,
            'dir/a.js': '',
          },
          'index.js',
          {
            resolveRequest: barrelResolver(),
            unstable_allowVirtualModules: true,
          },
          graphOptions,
        );

        await change('dir/c.js', '');

        expect(sourceOf(barrelPath())).toBe(
          "require('./dir/a');\nrequire('./dir/c');",
        );
      });

      test('it is kept out of the graph if no importer holds it', async () => {
        // index ──▶ bar ┈┈▶ barrel (virtual) ──▶ dir/a, then dir/c
        await build(
          {
            'index.js': "require('./bar');",
            'bar.js': unheldImport,
            'dir/a.js': '',
          },
          'index.js',
          {
            resolveRequest: barrelResolver(),
            unstable_allowVirtualModules: true,
          },
          graphOptions,
        );

        await change('dir/c.js', '');

        expect(
          revision.graph.dependencies.has(
            deriveVirtualModulePath(barrelPath()),
          ),
        ).toBe(false);
      });
    });
  });

  describe('with package exports off', () => {
    const resolverConfig = {unstable_enablePackageExports: false};

    test("a package's manifest changes its main", async () => {
      await build(
        {
          'index.js': "module.exports = require('pkg');",
          'node_modules/pkg/package.json': JSON.stringify({main: 'a.js'}),
          'node_modules/pkg/a.js': "module.exports = 'a';",
          'node_modules/pkg/b.js': "module.exports = 'b';",
        },
        'index.js',
        resolverConfig,
      );

      const delta = await change(
        'node_modules/pkg/package.json',
        JSON.stringify({main: 'b.js'}),
      );

      expect(modulePaths(delta.added.keys())).toEqual([
        path.join('node_modules', 'pkg', 'b.js'),
      ]);
    });

    test("a symlinked package's manifest changes its main", async () => {
      write('index.js', "module.exports = require('pkg');");
      write('packages/pkg/package.json', JSON.stringify({main: 'a.js'}));
      write('packages/pkg/a.js', "module.exports = 'a';");
      write('packages/pkg/b.js', "module.exports = 'b';");
      fs.mkdirSync(path.join(projectRoot, 'node_modules'));
      fs.symlinkSync(
        path.join('..', 'packages', 'pkg'),
        path.join(projectRoot, 'node_modules', 'pkg'),
        'junction',
      );
      await build({}, 'index.js', resolverConfig);

      const delta = await change(
        'packages/pkg/package.json',
        JSON.stringify({main: 'b.js'}),
      );

      expect(modulePaths(delta.added.keys())).toEqual([
        path.join('packages', 'pkg', 'b.js'),
      ]);
    });

    test("a manifest change fixes an optional dependency's main", async () => {
      await build(
        {
          'index.js': "try { require('pkg'); } catch {}",
          'node_modules/pkg/package.json': JSON.stringify({main: 'missing.js'}),
          'node_modules/pkg/a.js': "module.exports = 'a';",
        },
        'index.js',
        resolverConfig,
      );

      const delta = await change(
        'node_modules/pkg/package.json',
        JSON.stringify({main: 'a.js'}),
      );

      expect(modulePaths(delta.added.keys())).toEqual([
        path.join('node_modules', 'pkg', 'a.js'),
      ]);
    });
  });

  // The origin of each resolution, recorded by a custom resolver that defers
  // to Metro's.
  function countingResolver(): {
    origins: Array<string>,
    resolveRequest: CustomResolver,
  } {
    const origins: Array<string> = [];
    return {
      origins,
      resolveRequest: (context, moduleName, platform) => {
        origins.push(path.relative(projectRoot, context.originModulePath));
        return context.resolveRequest(context, moduleName, platform);
      },
    };
  }

  test('a manifest change revisits only the modules whose resolutions read it', async () => {
    const {origins, resolveRequest} = countingResolver();
    await build(
      {
        'index.js': "require('./a'); module.exports = require('pkg');",
        'a.js': "module.exports = require('./b');",
        'b.js': "module.exports = 'b';",
        'node_modules/pkg/package.json': JSON.stringify({main: 'a.js'}),
        'node_modules/pkg/a.js': "module.exports = 'a';",
        'node_modules/pkg/b.js': "module.exports = 'b';",
      },
      'index.js',
      {resolveRequest},
    );
    origins.length = 0;

    const delta = await change(
      'node_modules/pkg/package.json',
      JSON.stringify({main: 'b.js'}),
    );

    expect(modulePaths(delta.added.keys())).toEqual([
      path.join('node_modules', 'pkg', 'b.js'),
    ]);
    expect(origins).toEqual(['index.js', 'index.js']);
  });
});
