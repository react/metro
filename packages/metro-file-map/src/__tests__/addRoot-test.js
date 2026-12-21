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

import type {CrawlWatcher} from '../crawlers/node';
import type {
  CacheData,
  ChangeEvent,
  CrawlerOptions,
  FileData,
  FileMetadata,
  WatcherBackendOptions,
} from '../flow-types';
import type FileMapT from '../index';

import {AbstractWatcher} from '../watchers/AbstractWatcher';
import invariant from 'invariant';
import fs from 'node:fs';
import * as path from 'node:path';

jest.useRealTimers();

// Absolute path -> mtime, standing in for the file system seen by the crawler.
let mockFiles: Map<string, number>;
// Absolute path -> normal (rootDir-relative, POSIX) symlink target.
let mockSymlinks: Map<string, string>;

// What the node crawler returns of `getDifference`'s result.
const toCrawlResult = ({
  changedFiles,
  removedFiles,
}: {
  changedFiles: FileData,
  removedFiles: Set<string>,
  ...
}) => ({changedFiles, removedFiles});

const mockNodeCrawler = jest.fn((options: CrawlerOptions) => {
  const path = require('node:path');
  const files = new Map<string, FileMetadata>();
  for (const root of options.roots) {
    // Like a crawl of the disk, a crawl of a root through a symlink lists its
    // target's files under the path it was given.
    let realRoot = root;
    for (const [link, target] of mockSymlinks) {
      if (root === link || root.startsWith(link + path.sep)) {
        realRoot = path.join(options.rootDir, target, root.slice(link.length));
      }
    }
    for (const [absolutePath, mtime] of mockFiles) {
      if (absolutePath.startsWith(realRoot + path.sep)) {
        const givenPath = path.join(
          root,
          path.relative(realRoot, absolutePath),
        );
        files.set(path.relative(options.rootDir, givenPath), [
          mtime,
          42,
          0,
          null,
          0,
        ]);
      }
    }
    for (const [link, target] of mockSymlinks) {
      if (link.startsWith(root + path.sep)) {
        files.set(path.relative(options.rootDir, link), [
          0,
          0,
          0,
          null,
          target,
        ]);
      }
    }
  }
  return Promise.resolve(
    toCrawlResult(
      options.previousState.fileSystem.getDifference(files, {
        subpath: options.subpath,
      }),
    ),
  );
});

jest.mock('../crawlers/node', () => ({
  __esModule: true,
  default: mockNodeCrawler,
}));

// Absolute path -> a number to tell a directory from the one it replaced.
let mockDirectoryInodes: Map<string, number>;

// A directory exists, as stat sees it, if it holds a mock file.
function mockDirectoryIdentity(absolutePath: string) {
  const exists = Array.from(mockFiles.keys()).some(file =>
    file.startsWith(absolutePath + path.sep),
  );
  return exists ? String(mockDirectoryInodes.get(absolutePath) ?? 1) : null;
}

jest.mock('../lib/directoryIdentity', () => ({
  getDirectoryIdentity: async (absolutePath: string) =>
    mockDirectoryIdentity(absolutePath),
}));

type MockPoller = {
  onDirectory: () => void,
  reportExisting: boolean,
  stopped: boolean,
};
// Absolute path -> the latest poller started for it.
let mockPollers: Map<string, MockPoller>;

jest.mock('../lib/pollForDirectory', () => ({
  __esModule: true,
  default: (
    absolutePath: string,
    {
      onDirectory,
      reportExisting,
    }: {onDirectory: () => void, reportExisting: boolean, ...},
  ) => {
    const poller = {onDirectory, reportExisting, stopped: false};
    mockPollers.set(absolutePath, poller);
    return {
      stop: () => {
        poller.stopped = true;
      },
    };
  },
}));

// The delays waited for before each retry.
let mockDelays: Array<number>;

jest.mock('node:timers/promises', () => ({
  setTimeout: async (delay: number) => {
    mockDelays.push(delay);
  },
}));

let mockWatchers: Map<string, MockWatcher>;

class MockWatcher extends AbstractWatcher {
  constructor(root: string, opts: WatcherBackendOptions) {
    super(root, opts);
    mockWatchers.set(root, this);
  }

  static isSupported(): boolean {
    return true;
  }
  // Stands in for FallbackWatcher too, which a node crawl may report to
  getCrawlWatcher(): CrawlWatcher {
    return {
      onDirectory: () => {},
      onSkippedDirectory: async () => {},
      onSymlink: () => {},
    };
  }
}

jest.mock('../watchers/FallbackWatcher', () => MockWatcher);
jest.mock('../watchers/NativeWatcher', () => MockWatcher);

let FileMap: Class<FileMapT>;
let mockCacheContent: ?CacheData;

// Resolved, so that on Windows they carry a drive letter like the roots that
// addRoot() resolves.
const ROOT_DIR = path.resolve('/', 'repo', 'project');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const EXTERNAL_DIR = path.resolve('/', 'external');
const EXTERNAL_FILE = path.join(EXTERNAL_DIR, 'lib', 'helper.js');
const MISSING_DIR = path.resolve('/', 'missing');

function createFileMap(
  opts?: Readonly<{
    enableSymlinks?: boolean,
    roots?: ReadonlyArray<string>,
    watch?: boolean,
  }>,
): FileMapT {
  return new FileMap({
    cacheManagerFactory: () => ({
      end: async () => {},
      read: async () => mockCacheContent,
      write: async getSnapshot => {
        mockCacheContent = getSnapshot();
      },
    }),
    computeSha1: false,
    enableSymlinks: opts?.enableSymlinks ?? false,
    extensions: ['js'],
    healthCheck: {
      enabled: false,
      filePrefix: '.metro-file-map-health-check',
      interval: 10000,
      timeout: 1000,
    },
    maxWorkers: 1,
    plugins: [],
    resetCache: false,
    retainAllFiles: true,
    rootDir: ROOT_DIR,
    roots: opts?.roots ?? [SRC_DIR],
    useWatchman: false,
    watch: opts?.watch ?? false,
  });
}

const rootPaths = (fileMap: FileMapT) =>
  fileMap.getRoots().map(root => root.absolutePath);

const rootStatuses = (fileMap: FileMapT) =>
  fileMap.getRoots().map(root => [root.absolutePath, root.status]);

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out');
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

const nextChange = (fileMap: FileMapT): Promise<ChangeEvent> =>
  new Promise(resolve => fileMap.once('change', resolve));

const removeFilesUnder = (dir: string) => {
  for (const file of mockFiles.keys()) {
    if (file.startsWith(dir + path.sep)) {
      mockFiles.delete(file);
    }
  }
};

const filePaths = (
  files: Iterable<Readonly<[string, unknown]>>,
): Array<string> => Array.from(files, ([file]) => file);

describe('FileMap.addRoot', () => {
  let fileMap: FileMapT;

  beforeEach(() => {
    jest.resetModules();
    mockNodeCrawler.mockClear();
    mockCacheContent = null;
    mockWatchers = new Map();
    mockFiles = new Map([
      [path.join(SRC_DIR, 'index.js'), 1],
      [EXTERNAL_FILE, 1],
      [path.join(EXTERNAL_DIR, 'other.js'), 1],
    ]);
    mockSymlinks = new Map();
    mockPollers = new Map();
    mockDelays = [];
    mockDirectoryInodes = new Map();
    ({default: FileMap} = require('../'));
    fileMap = createFileMap();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fileMap.end();
  });

  test('throws if called before build()', () => {
    expect(() => fileMap.addRoot(EXTERNAL_DIR)).toThrow(
      'addRoot() must be called after build()',
    );
  });

  test('crawls the root, adds its files and emits a change event', async () => {
    const {fileSystem} = await fileMap.build();
    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(false);
    expect(fileMap.getRoots()).toEqual([
      {
        absolutePath: SRC_DIR,
        rootRelativePath: 'src',
        dynamic: false,
        status: 'live',
      },
    ]);

    const onChange = jest.fn<[ChangeEvent], void>();
    fileMap.on('change', onChange);
    await fileMap.addRoot(EXTERNAL_DIR);

    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(true);
    expect(fileMap.getRoots()).toEqual([
      {
        absolutePath: SRC_DIR,
        rootRelativePath: 'src',
        dynamic: false,
        status: 'live',
      },
      {
        absolutePath: EXTERNAL_DIR,
        rootRelativePath: path.relative(ROOT_DIR, EXTERNAL_DIR),
        dynamic: true,
        status: 'live',
      },
    ]);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(2);
    expect(mockNodeCrawler).toHaveBeenLastCalledWith(
      expect.objectContaining({
        roots: [EXTERNAL_DIR],
        subpath: path.relative(ROOT_DIR, EXTERNAL_DIR),
      }),
    );
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(filePaths(onChange.mock.calls[0][0].changes.addedFiles)).toEqual(
      [EXTERNAL_FILE, path.join(EXTERNAL_DIR, 'other.js')].map(file =>
        path.relative(ROOT_DIR, file),
      ),
    );
  });

  test('a path in the root is unmapped until its crawl is applied', async () => {
    const {fileSystem} = await fileMap.build();
    const isMapped = (filePath: string) =>
      fileSystem.isMapped(path.relative(ROOT_DIR, filePath));
    const missing = path.join(EXTERNAL_DIR, 'missing.js');
    expect(isMapped(missing)).toBe(false);

    let mappedAtChange;
    fileMap.on('change', () => {
      mappedAtChange = isMapped(missing);
    });
    await fileMap.addRoot(EXTERNAL_DIR);
    // Mapped by the time the change event reports the root's files.
    expect(mappedAtChange).toBe(true);
    expect(isMapped(path.join(SRC_DIR, 'missing.js'))).toBe(true);
  });

  test('is idempotent, including for concurrent calls', async () => {
    await fileMap.build();
    await Promise.all([
      fileMap.addRoot(EXTERNAL_DIR),
      fileMap.addRoot(EXTERNAL_DIR + path.sep),
    ]);
    await fileMap.addRoot(EXTERNAL_DIR);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(2);
    expect(rootPaths(fileMap)).toEqual([SRC_DIR, EXTERNAL_DIR]);
  });

  test.each([
    ['an initial root', SRC_DIR, [SRC_DIR]],
    [
      'within an initial root',
      path.join(SRC_DIR, 'nested'),
      [SRC_DIR, path.join(SRC_DIR, 'nested')],
    ],
  ])('does not crawl a root that is %s', async (_, root, expectedRoots) => {
    await fileMap.build();
    const onChange = jest.fn<[ChangeEvent], void>();
    fileMap.on('change', onChange);
    await fileMap.addRoot(root);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(rootPaths(fileMap)).toEqual(expectedRoots);
  });

  test('does not crawl a root within one added earlier, and waits for it', async () => {
    const {fileSystem} = await fileMap.build();
    // $FlowFixMe[unused-promise] Awaited through the nested root below
    fileMap.addRoot(EXTERNAL_DIR);
    await fileMap.addRoot(path.join(EXTERNAL_DIR, 'lib'));
    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(true);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(2);
    expect(rootPaths(fileMap)).toEqual([
      SRC_DIR,
      EXTERNAL_DIR,
      path.join(EXTERNAL_DIR, 'lib'),
    ]);
  });

  test('does not crawl a root within a filesystem root', async () => {
    const filesystemRoot = path.parse(ROOT_DIR).root;
    fileMap = createFileMap({roots: [filesystemRoot]});
    await fileMap.build();
    await fileMap.addRoot(EXTERNAL_DIR);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(1);
    expect(rootPaths(fileMap)).toEqual([filesystemRoot, EXTERNAL_DIR]);
  });

  test('crawls only what is new when a root contains existing roots', async () => {
    const {fileSystem} = await fileMap.build();
    mockFiles.set(path.join(ROOT_DIR, 'other.js'), 1);
    const onChange = jest.fn<[ChangeEvent], void>();
    fileMap.on('change', onChange);
    await fileMap.addRoot(ROOT_DIR);
    expect(fileSystem.exists(path.join(ROOT_DIR, 'other.js'))).toBe(true);
    expect(filePaths(onChange.mock.calls[0][0].changes.addedFiles)).toEqual([
      'other.js',
    ]);
  });

  test('a failed crawl rejects, and the root is not reported or mapped', async () => {
    const {fileSystem} = await fileMap.build();
    mockNodeCrawler.mockImplementationOnce(() =>
      Promise.reject(new Error('crawl failed')),
    );
    await expect(fileMap.addRoot(EXTERNAL_DIR)).rejects.toThrow(
      /^crawl failed$/,
    );
    expect(rootPaths(fileMap)).toEqual([SRC_DIR]);
    expect(
      fileSystem.isMapped(
        path.relative(ROOT_DIR, path.join(EXTERNAL_DIR, 'missing.js')),
      ),
    ).toBe(false);
    // A later attempt may succeed.
    await fileMap.addRoot(EXTERNAL_DIR);
    expect(rootPaths(fileMap)).toEqual([SRC_DIR, EXTERNAL_DIR]);
  });

  test('a root whose change listener throws is unmapped again', async () => {
    const {fileSystem} = await fileMap.build();
    fileMap.on('change', () => {
      throw new Error('listener failed');
    });
    await expect(fileMap.addRoot(EXTERNAL_DIR)).rejects.toThrow(
      'listener failed',
    );
    expect(rootPaths(fileMap)).toEqual([SRC_DIR]);
    expect(fileSystem.isMapped(path.relative(ROOT_DIR, EXTERNAL_FILE))).toBe(
      false,
    );
  });

  test('waits for build() to finish when called during it', async () => {
    const built = fileMap.build();
    const added = fileMap.addRoot(EXTERNAL_DIR);
    const {fileSystem} = await built;
    await added;
    expect(rootPaths(fileMap)).toEqual([SRC_DIR, EXTERNAL_DIR]);
    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(true);
  });

  test('adds a root reached through a symlink at its target', async () => {
    const link = path.join(SRC_DIR, 'node_modules', 'lib');
    const target = path.join(EXTERNAL_DIR, 'lib');
    mockSymlinks.set(
      link,
      path.relative(ROOT_DIR, target).replaceAll(path.sep, '/'),
    );
    fileMap = createFileMap({enableSymlinks: true});
    const {fileSystem} = await fileMap.build();

    await fileMap.addRoot(link);

    expect(rootPaths(fileMap)).toEqual([SRC_DIR, target]);
    expect(fileSystem.linkStats(link)?.fileType).toBe('l');
    expect(fileSystem.lookup(path.join(link, 'helper.js'))).toMatchObject({
      exists: true,
      realPath: EXTERNAL_FILE,
    });
  });

  test('does not apply or emit a crawl that finishes after end()', async () => {
    const {fileSystem} = await fileMap.build();
    let finishCrawl: () => void = () => {};
    const crawlStarted = new Promise<void>(resolveStarted => {
      mockNodeCrawler.mockImplementationOnce(
        options =>
          new Promise(resolve => {
            finishCrawl = () =>
              resolve(
                toCrawlResult(
                  options.previousState.fileSystem.getDifference(
                    new Map([
                      [
                        path.relative(ROOT_DIR, EXTERNAL_FILE),
                        [1, 42, 0, null, 0],
                      ],
                    ]),
                    {subpath: options.subpath},
                  ),
                ),
              );
            resolveStarted();
          }),
      );
    });
    const onChange = jest.fn();
    fileMap.on('change', onChange);

    const added = fileMap.addRoot(EXTERNAL_DIR);
    await crawlStarted;
    await fileMap.end();
    finishCrawl();

    await expect(added).rejects.toThrow();
    expect(onChange).not.toHaveBeenCalled();
    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(false);
  });

  test('added roots do not survive into an instance built from the cache', async () => {
    await fileMap.build();
    await fileMap.addRoot(EXTERNAL_DIR);
    await fileMap.end();

    // Simulate a crawler that reports only changes since the cached state,
    // as Watchman does, so that removal cannot come from the crawl.
    mockNodeCrawler.mockImplementationOnce(() =>
      Promise.resolve({changedFiles: new Map(), removedFiles: new Set()}),
    );
    fileMap = createFileMap();
    const {fileSystem} = await fileMap.build();

    expect(rootPaths(fileMap)).toEqual([SRC_DIR]);
    expect(fileSystem.exists(path.join(SRC_DIR, 'index.js'))).toBe(true);
    expect(fileSystem.exists(EXTERNAL_FILE)).toBe(false);
    expect(fileSystem.getAllFiles()).toEqual([path.join(SRC_DIR, 'index.js')]);
  });

  test('keeps the files of a root given through a symlink in an instance built from the cache', async () => {
    const linkedRoot = path.join(ROOT_DIR, 'node_modules', 'linked');
    const realFile = path.join(EXTERNAL_DIR, 'lib', 'helper.js');
    jest
      .spyOn(fs.promises, 'realpath')
      .mockImplementation(async (root: string) => {
        if (root === linkedRoot) {
          return path.join(EXTERNAL_DIR, 'lib');
        }
        throw new Error(`ENOENT: no such file or directory, '${root}'`);
      });
    // Like Watchman, list a root's files under its real path.
    mockNodeCrawler.mockImplementationOnce(options =>
      Promise.resolve(
        toCrawlResult(
          options.previousState.fileSystem.getDifference(
            new Map([
              [
                path.relative(ROOT_DIR, path.join(SRC_DIR, 'index.js')),
                [1, 42, 0, null, 0],
              ],
              [path.relative(ROOT_DIR, realFile), [1, 42, 0, null, 0]],
            ]),
          ),
        ),
      ),
    );
    const roots = [SRC_DIR, linkedRoot];
    fileMap = createFileMap({roots});
    await fileMap.build();
    await fileMap.end();

    // Like Watchman, report only changes since the cache.
    mockNodeCrawler.mockImplementationOnce(() =>
      Promise.resolve({changedFiles: new Map(), removedFiles: new Set()}),
    );
    fileMap = createFileMap({roots});
    const {fileSystem} = await fileMap.build();

    expect(fileSystem.exists(realFile)).toBe(true);
    expect(fileSystem.exists(path.join(SRC_DIR, 'index.js'))).toBe(true);
  });

  test('adds a missing directory as a pending root, without crawling or polling it', async () => {
    const {fileSystem} = await fileMap.build();
    const onChange = jest.fn<[ChangeEvent], void>();
    fileMap.on('change', onChange);
    await fileMap.addRoot(MISSING_DIR);
    expect(rootStatuses(fileMap)).toEqual([
      [SRC_DIR, 'live'],
      [MISSING_DIR, 'pending'],
    ]);
    expect(mockNodeCrawler).toHaveBeenCalledTimes(1);
    expect(mockPollers.size).toBe(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(fileSystem.exists(path.join(MISSING_DIR, 'index.js'))).toBe(false);
    // Its absence is known.
    expect(
      fileSystem.isMapped(
        path.relative(ROOT_DIR, path.join(MISSING_DIR, 'index.js')),
      ),
    ).toBe(true);
  });

  describe('in watch mode', () => {
    beforeEach(() => {
      fileMap = createFileMap({watch: true});
    });

    test('watches the added root and applies its changes', async () => {
      const {fileSystem} = await fileMap.build();
      expect([...mockWatchers.keys()]).toEqual([SRC_DIR]);

      await fileMap.addRoot(EXTERNAL_DIR);
      expect([...mockWatchers.keys()]).toEqual([SRC_DIR, EXTERNAL_DIR]);

      const changed = new Promise<ChangeEvent>(resolve =>
        fileMap.once('change', resolve),
      );
      mockWatchers.get(EXTERNAL_DIR)?.emitFileEvent({
        event: 'delete',
        relativePath: path.join('lib', 'helper.js'),
      });
      const {changes} = await changed;
      expect(filePaths(changes.removedFiles)).toEqual([
        path.relative(ROOT_DIR, EXTERNAL_FILE),
      ]);
      expect(fileSystem.exists(EXTERNAL_FILE)).toBe(false);
    });

    test('a failed recrawl changes nothing, and has its whole root recrawled', async () => {
      const onError = jest.fn<[Error], void>();
      fileMap.on('error', onError);
      const {fileSystem} = await fileMap.build();
      await fileMap.addRoot(EXTERNAL_DIR);
      const moved = path.join(EXTERNAL_DIR, 'moved', 'helper.js');
      mockFiles.delete(EXTERNAL_FILE);
      mockFiles.set(moved, 1);

      const {FileProcessor} = require('../lib/FileProcessor');
      jest
        .spyOn(FileProcessor.prototype, 'processBatch')
        .mockRejectedValueOnce(new Error('EMFILE'));
      let existedOnFailure;
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {
          existedOnFailure = fileSystem.exists(EXTERNAL_FILE);
        });
      const changed = nextChange(fileMap);
      mockWatchers
        .get(EXTERNAL_DIR)
        ?.emitFileEvent({event: 'recrawl', relativePath: ''});
      const {changes} = await changed;

      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('EMFILE'),
      );
      expect(existedOnFailure).toBe(true);
      expect(filePaths(changes.removedFiles)).toEqual([
        path.relative(ROOT_DIR, EXTERNAL_FILE),
      ]);
      expect(filePaths(changes.addedFiles)).toEqual([
        path.relative(ROOT_DIR, moved),
      ]);
      expect(onError).not.toHaveBeenCalled();
    });

    test('does not watch a root within an existing root', async () => {
      await fileMap.build();
      await fileMap.addRoot(path.join(SRC_DIR, 'nested'));
      expect([...mockWatchers.keys()]).toEqual([SRC_DIR]);
    });

    test('stops watching added roots on end()', async () => {
      await fileMap.build();
      await fileMap.addRoot(EXTERNAL_DIR);
      const stopWatching = jest.spyOn(
        // $FlowFixMe[incompatible-type] Flow 0.337
        mockWatchers.get(EXTERNAL_DIR),
        'stopWatching',
      );
      await fileMap.end();
      expect(stopWatching).toHaveBeenCalled();
    });

    test('stops watching a root that fails to be added', async () => {
      await fileMap.build();
      mockNodeCrawler.mockImplementationOnce(() =>
        Promise.reject(new Error('EACCES')),
      );
      const stopWatching = jest.spyOn(MockWatcher.prototype, 'stopWatching');
      await expect(fileMap.addRoot(EXTERNAL_DIR)).rejects.toThrow('EACCES');
      expect(stopWatching.mock.instances).toEqual([
        mockWatchers.get(EXTERNAL_DIR),
      ]);
    });

    test('does not crawl or watch a root again if it is lost while being added, which then fails', async () => {
      await fileMap.build();
      mockNodeCrawler.mockClear();
      mockNodeCrawler.mockImplementationOnce(async () => {
        mockWatchers.get(EXTERNAL_DIR)?.emitRootLost();
        throw new Error('EACCES');
      });
      await expect(fileMap.addRoot(EXTERNAL_DIR)).rejects.toThrow('EACCES');
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(mockNodeCrawler).toHaveBeenCalledTimes(1);
    });

    test('stops watching a root that is still being added on end()', async () => {
      await fileMap.build();
      const stopWatching = jest.spyOn(MockWatcher.prototype, 'stopWatching');
      let ended;
      jest
        .spyOn(MockWatcher.prototype, 'startWatching')
        .mockImplementationOnce(async () => {
          ended = fileMap.end();
        });
      await expect(fileMap.addRoot(EXTERNAL_DIR)).rejects.toThrow();
      await ended;
      expect(stopWatching.mock.instances).toContain(
        mockWatchers.get(EXTERNAL_DIR),
      );
    });

    describe('a pending root', () => {
      test('is polled, then crawled and watched once its directory appears', async () => {
        const {fileSystem} = await fileMap.build();
        await fileMap.addRoot(MISSING_DIR);
        expect(rootStatuses(fileMap)).toEqual([
          [SRC_DIR, 'live'],
          [MISSING_DIR, 'pending'],
        ]);
        expect([...mockWatchers.keys()]).toEqual([SRC_DIR]);
        const poller = mockPollers.get(MISSING_DIR);
        expect(poller).toMatchObject({reportExisting: true, stopped: false});

        mockFiles.set(path.join(MISSING_DIR, 'index.js'), 1);
        const changed = nextChange(fileMap);
        poller?.onDirectory();
        const {changes} = await changed;

        expect(filePaths(changes.addedFiles)).toEqual([
          path.relative(ROOT_DIR, path.join(MISSING_DIR, 'index.js')),
        ]);
        expect(fileSystem.exists(path.join(MISSING_DIR, 'index.js'))).toBe(
          true,
        );
        expect([...mockWatchers.keys()]).toEqual([SRC_DIR, MISSING_DIR]);
        await until(() => fileMap.getRoots()[1].status === 'live');
      });

      test('stays pending, and is polled again, if its directory is gone by the time it is checked', async () => {
        await fileMap.build();
        await fileMap.addRoot(MISSING_DIR);
        const poller = mockPollers.get(MISSING_DIR);
        poller?.onDirectory();
        await until(() => mockPollers.get(MISSING_DIR) !== poller);
        expect(rootStatuses(fileMap)[1]).toEqual([MISSING_DIR, 'pending']);
        expect([...mockWatchers.keys()]).toEqual([SRC_DIR]);
      });

      test.each([
        ['deleted', (file: string) => mockFiles.delete(file)],
        ['replaced', () => mockDirectoryInodes.set(MISSING_DIR, 2)],
      ])(
        'stays pending, to be found again, if its directory is %s before it is watched',
        async (_, change) => {
          await fileMap.build();
          const file = path.join(MISSING_DIR, 'index.js');
          mockFiles.set(file, 1);
          jest
            .spyOn(MockWatcher.prototype, 'startWatching')
            .mockImplementationOnce(async () => {
              change(file);
              throw new Error('ENOENT');
            });
          await fileMap.addRoot(MISSING_DIR);
          expect(rootStatuses(fileMap)[1]).toEqual([MISSING_DIR, 'pending']);
          expect(mockPollers.get(MISSING_DIR)?.reportExisting).toBe(true);
        },
      );

      test('stays pending, and is unwatched, if its directory is deleted before it is crawled', async () => {
        await fileMap.build();
        const file = path.join(MISSING_DIR, 'index.js');
        mockFiles.set(file, 1);
        mockNodeCrawler.mockImplementationOnce(async () => {
          mockFiles.delete(file);
          throw new Error('ENOENT');
        });
        const stopWatching = jest.spyOn(MockWatcher.prototype, 'stopWatching');
        await fileMap.addRoot(MISSING_DIR);
        expect(rootStatuses(fileMap)[1]).toEqual([MISSING_DIR, 'pending']);
        expect(stopWatching).toHaveBeenCalledTimes(1);
      });

      const failOnce = {
        watched: (error: Error) =>
          jest
            .spyOn(MockWatcher.prototype, 'startWatching')
            .mockRejectedValueOnce(error),
        crawled: (error: Error) =>
          mockNodeCrawler.mockImplementationOnce(() => Promise.reject(error)),
      };

      test.each(['watched', 'crawled'])(
        'is tried again if it cannot be %s once it appears',
        async step => {
          const onError = jest.fn<[Error], void>();
          fileMap.on('error', onError);
          const {fileSystem} = await fileMap.build();
          await fileMap.addRoot(MISSING_DIR);
          const file = path.join(MISSING_DIR, 'index.js');
          mockFiles.set(file, 1);
          failOnce[step](new Error('EACCES'));
          mockPollers.get(MISSING_DIR)?.onDirectory();
          await until(() => fileMap.getRoots()[1].status === 'live');

          expect(fileSystem.exists(file)).toBe(true);
          expect(onError).not.toHaveBeenCalled();
        },
      );

      test.each(['watched', 'crawled'])(
        'is unwatched and unmapped, and waits for its directory to be replaced, if it still cannot be %s after retrying',
        async step => {
          const onError = jest.fn<[Error], void>();
          fileMap.on('error', onError);
          const {fileSystem} = await fileMap.build();
          await fileMap.addRoot(MISSING_DIR);
          const poller = mockPollers.get(MISSING_DIR);
          const file = path.join(MISSING_DIR, 'index.js');
          mockFiles.set(file, 1);
          // A resource limit, which the watcher reports as a WatchError itself.
          const error = new Error('ENOSPC');
          // $FlowFixMe[prop-missing] - Node's system errors carry a code
          error.code = 'ENOSPC';
          // $FlowFixMe[prop-missing] - and the syscall that failed
          error.syscall = 'watch';
          for (let i = 0; i < 6; i++) {
            failOnce[step](error);
          }
          const stopWatching = jest.spyOn(
            MockWatcher.prototype,
            'stopWatching',
          );
          poller?.onDirectory();
          await until(() => mockPollers.get(MISSING_DIR) !== poller);

          expect(mockDelays).toEqual([0, 1000, 2000, 4000, 8000]);
          expect(onError).toHaveBeenCalledWith(
            expect.objectContaining({
              name: 'WatchError',
              root: MISSING_DIR,
              cause: error,
            }),
          );
          expect(rootStatuses(fileMap)[1]).toEqual([MISSING_DIR, 'pending']);
          expect(mockPollers.get(MISSING_DIR)?.reportExisting).toBe(false);
          expect(fileSystem.isMapped(path.relative(ROOT_DIR, file))).toBe(
            false,
          );
          expect(stopWatching).toHaveBeenCalled();
        },
      );

      test('has roots within it pending with it, polled once, and live with it', async () => {
        await fileMap.build();
        const nested = path.join(MISSING_DIR, 'nested');
        await fileMap.addRoot(MISSING_DIR);
        await fileMap.addRoot(nested);
        expect(rootStatuses(fileMap)).toEqual([
          [SRC_DIR, 'live'],
          [MISSING_DIR, 'pending'],
          [nested, 'pending'],
        ]);
        expect([...mockPollers.keys()]).toEqual([MISSING_DIR]);

        mockFiles.set(path.join(nested, 'index.js'), 1);
        mockPollers.get(MISSING_DIR)?.onDirectory();
        await until(() => fileMap.getRoots()[2].status === 'live');
        expect(rootStatuses(fileMap)[1]).toEqual([MISSING_DIR, 'live']);
      });

      test('within a root added after it goes live by itself', async () => {
        await fileMap.build();
        const nested = path.join(EXTERNAL_DIR, 'nested');
        await fileMap.addRoot(nested);
        await fileMap.addRoot(EXTERNAL_DIR);
        expect(rootStatuses(fileMap).slice(1)).toEqual([
          [nested, 'pending'],
          [EXTERNAL_DIR, 'live'],
        ]);

        mockFiles.set(path.join(nested, 'index.js'), 1);
        mockPollers.get(nested)?.onDirectory();
        await until(() => fileMap.getRoots()[1].status === 'live');
        expect(mockWatchers.has(nested)).toBe(true);
      });

      test('stops being polled on end()', async () => {
        await fileMap.build();
        await fileMap.addRoot(MISSING_DIR);
        await fileMap.end();
        expect(mockPollers.get(MISSING_DIR)?.stopped).toBe(true);
      });
    });

    describe('when the watch of a root is lost', () => {
      test.each([
        ['an added root', [SRC_DIR]],
        ['a root given in `roots`', [SRC_DIR, EXTERNAL_DIR]],
      ])(
        'and its directory is gone, %s removes its files and goes pending, then returns',
        async (_, roots) => {
          fileMap = createFileMap({roots, watch: true});
          const {fileSystem} = await fileMap.build();
          if (!roots.includes(EXTERNAL_DIR)) {
            await fileMap.addRoot(EXTERNAL_DIR);
          }
          const backend = mockWatchers.get(EXTERNAL_DIR);
          invariant(backend != null, 'Expected a backend for the root');
          const stopWatching = jest.spyOn(backend, 'stopWatching');

          removeFilesUnder(EXTERNAL_DIR);
          const removed = nextChange(fileMap);
          backend.emitRootLost();
          const {changes} = await removed;

          expect(filePaths(changes.removedFiles).sort()).toEqual(
            [EXTERNAL_FILE, path.join(EXTERNAL_DIR, 'other.js')]
              .map(file => path.relative(ROOT_DIR, file))
              .sort(),
          );
          expect(fileSystem.exists(EXTERNAL_FILE)).toBe(false);
          expect(stopWatching).toHaveBeenCalled();
          await until(() => fileMap.getRoots()[1].status === 'pending');
          expect(mockPollers.get(EXTERNAL_DIR)).toMatchObject({
            reportExisting: true,
          });

          mockFiles.set(EXTERNAL_FILE, 2);
          const added = nextChange(fileMap);
          mockPollers.get(EXTERNAL_DIR)?.onDirectory();
          expect(filePaths((await added).changes.addedFiles)).toEqual([
            path.relative(ROOT_DIR, EXTERNAL_FILE),
          ]);
          expect(mockWatchers.get(EXTERNAL_DIR)).not.toBe(backend);
          await until(() => fileMap.getRoots()[1].status === 'live');
        },
      );

      test('and another directory is in its place, it is watched and crawled again', async () => {
        const {fileSystem} = await fileMap.build();
        await fileMap.addRoot(EXTERNAL_DIR);
        const backend = mockWatchers.get(EXTERNAL_DIR);

        mockDirectoryInodes.set(EXTERNAL_DIR, 2);
        mockFiles.delete(path.join(EXTERNAL_DIR, 'other.js'));
        mockFiles.set(path.join(EXTERNAL_DIR, 'new.js'), 1);
        const changed = nextChange(fileMap);
        backend?.emitRootLost();
        const {changes} = await changed;

        expect(filePaths(changes.addedFiles)).toEqual([
          path.relative(ROOT_DIR, path.join(EXTERNAL_DIR, 'new.js')),
        ]);
        expect(filePaths(changes.removedFiles)).toEqual([
          path.relative(ROOT_DIR, path.join(EXTERNAL_DIR, 'other.js')),
        ]);
        expect(fileSystem.exists(EXTERNAL_FILE)).toBe(true);
        expect(mockWatchers.get(EXTERNAL_DIR)).not.toBe(backend);
        expect(rootStatuses(fileMap)[1]).toEqual([EXTERNAL_DIR, 'live']);
        expect(mockPollers.size).toBe(0);
      });

      test('of rootDir, only the files under it are removed', async () => {
        fileMap = createFileMap({roots: [ROOT_DIR, EXTERNAL_DIR], watch: true});
        const {fileSystem} = await fileMap.build();
        const backend = mockWatchers.get(ROOT_DIR);

        removeFilesUnder(ROOT_DIR);
        backend?.emitRootLost();
        await until(() => fileMap.getRoots()[0].status === 'pending');
        expect(fileSystem.exists(path.join(SRC_DIR, 'index.js'))).toBe(false);
        expect(fileSystem.exists(EXTERNAL_FILE)).toBe(true);

        mockFiles.set(path.join(SRC_DIR, 'index.js'), 2);
        mockPollers.get(ROOT_DIR)?.onDirectory();
        await until(() => fileMap.getRoots()[0].status === 'live');
        expect(fileSystem.exists(path.join(SRC_DIR, 'index.js'))).toBe(true);
        expect(mockWatchers.get(ROOT_DIR)).not.toBe(backend);
      });

      test('during the build, it goes pending once the build has finished', async () => {
        fileMap = createFileMap({roots: [SRC_DIR, MISSING_DIR], watch: true});
        jest
          .spyOn(MockWatcher.prototype, 'startWatching')
          .mockImplementation(async () => {
            mockWatchers.get(MISSING_DIR)?.emitRootLost();
          });
        await fileMap.build();
        await until(() => fileMap.getRoots()[1].status === 'pending');
        expect(mockPollers.get(MISSING_DIR)?.stopped).toBe(false);
      });

      test('again while it is being watched, the later loss wins', async () => {
        await fileMap.build();
        await fileMap.addRoot(EXTERNAL_DIR);
        const firstBackend = mockWatchers.get(EXTERNAL_DIR);
        let finishStarting: () => void = () => {};
        jest
          .spyOn(MockWatcher.prototype, 'startWatching')
          .mockImplementationOnce(
            () =>
              new Promise(resolve => {
                finishStarting = resolve;
              }),
          );
        firstBackend?.emitRootLost();
        await until(() => mockWatchers.get(EXTERNAL_DIR) !== firstBackend);

        removeFilesUnder(EXTERNAL_DIR);
        mockWatchers.get(EXTERNAL_DIR)?.emitRootLost();
        await new Promise(resolve => setTimeout(resolve, 20));
        finishStarting();

        await until(() => mockPollers.has(EXTERNAL_DIR));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(rootStatuses(fileMap)[1]).toEqual([EXTERNAL_DIR, 'pending']);
      });
    });
  });
});
