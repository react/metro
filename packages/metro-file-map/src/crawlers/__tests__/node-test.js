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
  CrawlerOptions,
  CrawlResult,
  FileData,
  FileMetadata,
  FileSystem,
  PerfLogger,
} from '../../flow-types';
import type TreeFSType from '../../lib/TreeFS';
import type {CrawlWatcher} from '../node';

type TestCrawlerOptions = Readonly<{
  ...Omit<
    CrawlerOptions,
    'computeSha1' | 'includeSymlinks' | 'onStatus' | 'previousState',
  >,
  previousState: Readonly<{fileSystem: FileSystem}>,
}>;

let mockPathModule;
jest.mock('node:path', () => mockPathModule);

// The platform-specific path helper `p` for the fs mock
let mockP: (filePath: string) => string;

jest.useRealTimers();

jest.mock('node:fs', () => {
  const slash = require('slash');
  let mtime = 32;
  const size = 42;
  const stat = (
    path: string,
    callback: (error: null, stats: {...}) => void,
  ) => {
    setTimeout(
      () =>
        callback(null, {
          isDirectory() {
            return slash(path).endsWith('/directory');
          },
          isSymbolicLink() {
            return slash(path).endsWith('symlink');
          },
          mtime: {
            getTime() {
              return mtime++;
            },
          },
          size,
        }),
      0,
    );
  };
  return {
    lstat: jest.fn(stat),
    readdir: jest.fn((dir, options, callback) => {
      // readdir has an optional `options` arg that's in the middle of the args list.
      // we always provide it in practice, but let's try to handle the case where it's not
      // provided too
      if (typeof callback === 'undefined') {
        if (typeof options === 'function') {
          callback = options;
        }
        throw new Error('readdir: callback is not a function!');
      }

      if (dir === mockP('/project/fruits')) {
        setTimeout(
          () =>
            callback(null, [
              {
                isDirectory: () => true,
                isSymbolicLink: () => false,
                name: 'directory',
              },
              {
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name: 'tomato.js',
              },
              {
                isDirectory: () => false,
                isSymbolicLink: () => true,
                name: 'symlink',
              },
            ]),
          0,
        );
      } else if (dir === mockP('/project/fruits/directory')) {
        setTimeout(
          () =>
            callback(null, [
              {
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name: 'strawberry.js',
              },
            ]),
          0,
        );
      } else if (dir === mockP('/project/prototype')) {
        setTimeout(
          () =>
            callback(
              null,
              [
                'a.js',
                'b.constructor',
                'c.toString',
                'd.__proto__',
                'e.hasOwnProperty',
              ].map(name => ({
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name,
              })),
            ),
          0,
        );
      } else if (dir === mockP('/project/dotfiles')) {
        setTimeout(
          () =>
            callback(
              null,
              [
                '.env',
                '.env.local',
                '.envrc',
                '.js',
                'env',
                'index.js',
                'types.d.ts',
              ].map(name => ({
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name,
              })),
            ),
          0,
        );
      } else if (dir === mockP('/project/named')) {
        setTimeout(
          () =>
            callback(
              null,
              ['a.js', 'BUCK', 'NOTBUCK', 'README'].map(name => ({
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name,
              })),
            ),
          0,
        );
      } else if (dir === mockP('/project')) {
        setTimeout(
          () =>
            callback(null, [
              {
                isDirectory: () => true,
                isSymbolicLink: () => false,
                name: 'fruits',
              },
            ]),
          0,
        );
      } else if (dir === mockP('/')) {
        setTimeout(
          () =>
            callback(null, [
              {
                isDirectory: () => true,
                isSymbolicLink: () => false,
                name: 'project',
              },
            ]),
          0,
        );
      } else if (dir === mockP('/error')) {
        setTimeout(() => callback({code: 'ENOTDIR'}, undefined), 0);
      }
    }),
    stat: jest.fn(stat),
  };
});

const pearMatcher = (path: string) => /pear/.test(path);

describe.each([['win32'], ['posix']])('node crawler on %s', platform => {
  // Convenience function to write paths with posix separators but convert them
  // to system separators
  const p: (filePath: string) => string = filePath =>
    platform === 'win32'
      ? filePath.replace(/\//g, '\\').replace(/^\\/, 'C:\\')
      : filePath;
  const createMap = (obj: {readonly [path: string]: FileMetadata}): FileData =>
    new Map(Object.keys(obj).map(key => [p(key), obj[key]]));

  const rootDir = p('/project');
  const processFile = () => {
    throw new Error('Not implemented');
  };
  let TreeFS: Class<TreeFSType>;
  let emptyFS: TreeFSType;
  let getFS: (files: FileData) => TreeFSType;
  let nodeCrawl: (
    options: CrawlerOptions,
    watchers?: ?ReadonlyArray<?CrawlWatcher>,
  ) => Promise<CrawlResult>;

  const crawl = (
    {previousState, ...options}: TestCrawlerOptions,
    watchers?: ReadonlyArray<CrawlWatcher>,
  ): Promise<CrawlResult> =>
    nodeCrawl(
      {
        ...options,
        computeSha1: false,
        includeSymlinks: false,
        onStatus: () => {},
        previousState: {...previousState, clocks: new Map()},
      },
      watchers,
    );

  beforeEach(() => {
    jest.resetModules();
    mockPathModule = jest.requireActual<{}>('path')[platform];
    mockP = p;
    TreeFS = require('../../lib/TreeFS').default;
    emptyFS = new TreeFS({rootDir, files: new Map(), processFile});
    getFS = files => new TreeFS({rootDir, files, processFile});
  });

  test('updates only changed files', async () => {
    nodeCrawl = require('../node').default;

    // The readdir mock returns tomato.js (mtime=32) and
    // directory/strawberry.js (mtime=33). In this test, tomato is unchanged
    // and strawberry is changed.
    const files = createMap({
      'fruits/directory/strawberry.js': [30, 40, 1, null, 0],
      'fruits/tomato.js': [32, 42, 1, null, 0],
    });

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: getFS(files)},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    // Tomato is not included because its mtime is unchanged
    expect(changedFiles).toEqual(
      createMap({
        'fruits/directory/strawberry.js': [33, 42, 0, null, 0],
      }),
    );

    expect(removedFiles).toEqual(new Set());
  });

  test('returns removed files', async () => {
    nodeCrawl = require('../node').default;

    // In this test sample, previouslyExisted was present before and will not
    // be found when crawling this directory.
    const files = createMap({
      'fruits/previouslyExisted.js': [30, 40, 1, null, 0],
      'fruits/directory/strawberry.js': [33, 42, 0, null, 0],
      'fruits/tomato.js': [32, 42, 0, null, 0],
    });

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: getFS(files)},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    expect(changedFiles).toEqual(new Map());
    expect(removedFiles).toEqual(new Set([p('fruits/previouslyExisted.js')]));
  });

  test('completes with empty roots', async () => {
    nodeCrawl = require('../node').default;

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [],
    });

    expect(changedFiles).toEqual(new Map());
    expect(removedFiles).toEqual(new Set());
  });

  test('completes with fs.readdir throwing an error', async () => {
    nodeCrawl = require('../node').default;

    const mockConsole = {
      ...global.console,
      warn: jest.fn(),
    };

    const {changedFiles, removedFiles} = await crawl({
      console: mockConsole,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/error')],
    });

    expect(mockConsole.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Error "ENOTDIR" reading contents of "${p('/error')}"`,
      ),
    );
    expect(changedFiles).toEqual(new Map());
    expect(removedFiles).toEqual(new Set());
  });

  test('warns when fs.lstat fails for a crawled file', async () => {
    nodeCrawl = require('../node').default;
    const fs = require('node:fs');
    // $FlowFixMe[prop-missing] `fs` is mocked with jest.fn in this suite.
    fs.lstat.mockImplementation((file, callback) =>
      setTimeout(
        // $FlowFixMe[incompatible-call] Mock error need not be a Stats.
        () => callback({code: 'EACCES'}, undefined),
        0,
      ),
    );

    const mockConsole = {
      ...global.console,
      warn: jest.fn(),
    };

    // A scoped recrawl stats regular files, so both files hit lstat.
    const {changedFiles, removedFiles} = await crawl({
      console: mockConsole,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
      subpath: p('fruits'),
    });

    expect(mockConsole.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Error "EACCES" reading "${p('/project/fruits/tomato.js')}"`,
      ),
    );
    expect(changedFiles).toEqual(new Map());
    expect(removedFiles).toEqual(new Set());
  });

  test('uses the withFileTypes option with readdir', async () => {
    nodeCrawl = require('../node').default;
    const fs = require('node:fs');

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    // New files are recorded without a stat.
    expect(changedFiles).toEqual(
      createMap({
        'fruits/directory/strawberry.js': [null, null, 0, null, 0],
        'fruits/tomato.js': [null, null, 0, null, 0],
      }),
    );
    expect(removedFiles).toEqual(new Set());
    // once for /project/fruits, once for /project/fruits/directory
    expect(fs.readdir).toHaveBeenCalledTimes(2);
    expect(fs.lstat).not.toHaveBeenCalled();
  });

  test("does not stat a file that was not stat'd before", async () => {
    nodeCrawl = require('../node').default;
    const fs = require('node:fs');

    // Neither file has any data derived from its content, so neither can be
    // stale, whatever has changed on disk.
    const files = createMap({
      'fruits/directory/strawberry.js': [null, null, 0, null, 0],
      'fruits/tomato.js': [null, null, 0, null, 0],
    });

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: getFS(files)},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    expect(changedFiles).toEqual(new Map());
    expect(removedFiles).toEqual(new Set());
    expect(fs.lstat).not.toHaveBeenCalled();
  });

  test("stats only the files that were stat'd before, without looking them up", async () => {
    nodeCrawl = require('../node').default;
    const fs = require('node:fs');

    const files = createMap({
      'fruits/directory/strawberry.js': [null, null, 0, null, 0],
      'fruits/tomato.js': [30, 40, 1, 'abc', 0],
    });
    const fileSystem = getFS(files);
    // The comparison with the previous file map finds them.
    const lookup = jest.spyOn(fileSystem, 'lookup');
    const linkStats = jest.spyOn(fileSystem, 'linkStats');

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    // tomato.js's mtime is now 32, so its SHA-1 is no longer valid.
    expect(changedFiles).toEqual(
      createMap({'fruits/tomato.js': [32, 42, 0, null, 0]}),
    );
    expect(fs.lstat).toHaveBeenCalledTimes(1);
    expect(fs.lstat).toHaveBeenCalledWith(
      p('/project/fruits/tomato.js'),
      expect.any(Function),
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(linkStats).not.toHaveBeenCalled();
  });

  test('does not compare a file with one reached through a previous symlink', async () => {
    nodeCrawl = require('../node').default;

    // Before, `directory` was a symlink to `other`, whose strawberry.js has the
    // same modified time as the crawled one (as a hard link would).
    const files = createMap({
      'fruits/directory': [0, 0, 0, null, 'fruits/other'],
      'fruits/other/strawberry.js': [32, 42, 1, 'abc', 0],
      'fruits/tomato.js': [null, null, 0, null, 0],
    });

    const {changedFiles, removedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: getFS(files)},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
    });

    expect(changedFiles).toEqual(
      createMap({'fruits/directory/strawberry.js': [null, null, 0, null, 0]}),
    );
    expect(removedFiles).toEqual(
      new Set([p('fruits/directory'), p('fruits/other/strawberry.js')]),
    );
  });

  test("a scoped recrawl stats files that weren't stat'd before", async () => {
    nodeCrawl = require('../node').default;
    const fs = require('node:fs');

    const files = createMap({
      'fruits/directory/strawberry.js': [null, null, 0, null, 0],
      'fruits/tomato.js': [null, null, 0, null, 0],
    });

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: getFS(files)},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/fruits')],
      subpath: p('fruits'),
    });

    // Their contents may have been read outside the file map, so they're
    // reported as changed.
    expect(changedFiles).toEqual(
      new Map([
        [
          p('fruits/directory/strawberry.js'),
          [expect.any(Number), 42, 0, null, 0],
        ],
        [p('fruits/tomato.js'), [expect.any(Number), 42, 0, null, 0]],
      ]),
    );
    expect(fs.lstat).toHaveBeenCalledTimes(2);
  });

  test("reports each root's directories and symlinks to its watcher", async () => {
    nodeCrawl = require('../node').default;
    const reported: Array<Array<string>> = [[], []];
    const watcherFor = (i: number) => ({
      onDirectory: (dir: string) => reported[i].push(dir),
      onSkippedDirectory: async () => {},
      onSymlink: (symlink: string) => reported[i].push(`link:${symlink}`),
    });

    await crawl(
      {
        console: global.console,
        previousState: {fileSystem: emptyFS},
        extensions: ['js'],
        ignore: pearMatcher,
        rootDir,
        roots: [p('/project/fruits'), p('/project/prototype')],
      },
      [watcherFor(0), watcherFor(1)],
    );

    expect(reported).toEqual([
      [
        p('/project/fruits'),
        p('/project/fruits/directory'),
        `link:${p('/project/fruits/symlink')}`,
      ],
      [p('/project/prototype')],
    ]);
  });

  test('aborts the crawl on pre-aborted signal', async () => {
    nodeCrawl = require('../node').default;
    const err = new Error('aborted for test');
    await expect(
      crawl({
        console: global.console,
        abortSignal: AbortSignal.abort(err),
        previousState: {fileSystem: emptyFS},
        extensions: ['js', 'json'],
        ignore: pearMatcher,
        rootDir,
        roots: [p('/project/fruits'), p('/project/vegetables')],
      }),
    ).rejects.toThrow(err);
  });

  test('aborts the crawl if signalled after start', async () => {
    const err = new Error('aborted for test');
    const abortController = new AbortController();

    // Pass a fake perf logger that will trigger the abort controller
    const fakePerfLogger: PerfLogger = {
      point() {
        abortController.abort(err);
      },
      annotate() {
        abortController.abort(err);
      },
      subSpan() {
        return fakePerfLogger;
      },
    };

    nodeCrawl = require('../node').default;
    await expect(
      crawl({
        console: global.console,
        perfLogger: fakePerfLogger,
        abortSignal: abortController.signal,
        previousState: {fileSystem: emptyFS},
        extensions: ['js', 'json'],
        ignore: pearMatcher,
        rootDir,
        roots: [p('/project/fruits')],
      }),
    ).rejects.toThrow(err);
  });

  test('only crawls files with a listed extension', async () => {
    nodeCrawl = require('../node').default;

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/prototype')],
    });

    // Extensions that name Object.prototype properties are not listed.
    expect([...changedFiles.keys()]).toEqual([p('prototype/a.js')]);
  });

  test('crawls dotfiles and multi-part extensions with a listed extension', async () => {
    nodeCrawl = require('../node').default;

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js', 'env', 'd.ts'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/dotfiles')],
    });

    expect([...changedFiles.keys()].sort()).toEqual(
      [
        'dotfiles/.env',
        'dotfiles/.js',
        'dotfiles/index.js',
        'dotfiles/types.d.ts',
      ].map(p),
    );
  });

  test('also crawls files with a listed basename', async () => {
    nodeCrawl = require('../node').default;

    const {changedFiles} = await crawl({
      additionalBasenames: ['BUCK'],
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir,
      roots: [p('/project/named')],
    });

    expect(new Set(changedFiles.keys())).toEqual(
      new Set([p('named/a.js'), p('named/BUCK')]),
    );
  });

  test('crawls a root that is the parent of rootDir', async () => {
    nodeCrawl = require('../node').default;

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {
        fileSystem: new TreeFS({rootDir: p('/project/fruits'), processFile}),
      },
      extensions: ['js'],
      ignore: pearMatcher,
      rootDir: p('/project/fruits'),
      roots: [p('/project')],
    });

    // Files under rootDir are normal paths relative to it, not '../fruits/…'.
    expect([...changedFiles.keys()].sort()).toEqual(
      ['directory/strawberry.js', 'tomato.js'].map(p),
    );
  });

  test.each([
    ['a trailing separator', '/project/fruits/'],
    ["'..' segments", '/project/vegetables/../fruits'],
  ])('crawls a root with %s by its normal path', async (_, root) => {
    nodeCrawl = require('../node').default;
    const ignore = jest.fn(pearMatcher);

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore,
      rootDir,
      roots: [p(root)],
    });

    expect([...changedFiles.keys()].sort()).toEqual(
      ['fruits/directory/strawberry.js', 'fruits/tomato.js'].map(p),
    );
    expect(ignore).toHaveBeenCalledWith(p('/project/fruits/directory'));
  });

  test('crawls from a filesystem root without doubling separators', async () => {
    const fs = require('node:fs');
    nodeCrawl = require('../node').default;
    const ignore = jest.fn(pearMatcher);

    const {changedFiles} = await crawl({
      console: global.console,
      previousState: {fileSystem: emptyFS},
      extensions: ['js'],
      ignore,
      rootDir,
      roots: [p('/')],
    });

    expect([...changedFiles.keys()].sort()).toEqual(
      ['fruits/directory/strawberry.js', 'fruits/tomato.js'].map(p),
    );
    expect(ignore).toHaveBeenCalledWith(p('/project'));
    expect(fs.readdir).toHaveBeenCalledWith(
      p('/project/fruits/directory'),
      expect.anything(),
      expect.any(Function),
    );
  });
});
