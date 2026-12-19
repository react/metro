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
  Crawler,
  CrawlerOptions,
  CrawlResult,
  FileData,
  FileMetadata,
  WatcherBackendChangeEvent,
} from '../flow-types';
import type {WatcherOptions} from '../Watcher';

import TreeFS from '../lib/TreeFS';
import {Watcher, WatchError} from '../Watcher';
import * as fs from 'node:fs';
import * as path from 'node:path';

const mockWatchmanCrawl = jest.fn<[CrawlerOptions], Promise<CrawlResult>>();
const mockNodeCrawl = jest.fn<
  [CrawlerOptions] | [CrawlerOptions, ReadonlyArray<?CrawlWatcher>],
  Promise<CrawlResult>,
>();
jest.mock(
  '../crawlers/watchman',
  () => (options: CrawlerOptions) => mockWatchmanCrawl(options),
);
jest.mock(
  '../crawlers/node',
  () =>
    (options: CrawlerOptions, crawlWatchers?: ?ReadonlyArray<?CrawlWatcher>) =>
      crawlWatchers != null
        ? mockNodeCrawl(options, crawlWatchers)
        : mockNodeCrawl(options),
);

type MockBackend = {
  kind: 'fallback' | 'native' | 'watchman',
  root: string,
  clocks: ?Map<string, string>,
  crawlFed: boolean,
  crawledDirectories: Array<string>,
  emit: (event: WatcherBackendChangeEvent) => void,
  emitError: (error: Error) => void,
};
const mockStartedBackends: Array<MockBackend> = [];
const mockStoppedRoots: Array<string> = [];
let mockNativeLiveOnStart = true;
let mockNativeSupported = true;
let mockStartError: ?Error = null;
// The roots that fail to start with `mockStartError`, or null for every root.
let mockStartErrorRoots: ?ReadonlyArray<string> = null;
// A root whose start waits for `promise`.
let mockSlowStart: ?{root: string, promise: Promise<void>} = null;
let mockBackendsCreated = 0;
// Roots whose backends report them lost as they start.
let mockLostRoots: ReadonlyArray<string> = [];
// Roots whose backends report an error as they start.
let mockFailingRoots: ReadonlyArray<string> = [];
function mockBackendClass(kind: MockBackend['kind']) {
  return class {
    readonly root: string;
    #root: string;
    #clocks: ?Map<string, string>;
    #crawlFed: boolean;
    #crawledDirectories: Array<string> = [];
    #listener: ?(event: WatcherBackendChangeEvent) => void;
    #errorListener: ?(error: Error) => void;
    static isSupported(): boolean {
      return kind !== 'native' || mockNativeSupported;
    }
    static isLiveOnStart(): boolean {
      return kind !== 'native' || mockNativeLiveOnStart;
    }
    static isRestartable(): boolean {
      return kind === 'native';
    }
    constructor(
      root: string,
      opts: {clocks?: ?Map<string, string>, crawlFed?: boolean, ...},
    ) {
      mockBackendsCreated++;
      this.root = path.resolve(root);
      this.#root = root;
      this.#clocks = opts.clocks;
      this.#crawlFed = opts.crawlFed === true;
    }
    getCrawlWatcher(): CrawlWatcher {
      return {
        onDirectory: dir => {
          this.#crawledDirectories.push(dir);
        },
        onSkippedDirectory: async () => {},
        onSymlink: () => {},
      };
    }
    onFileEvent(listener: (event: WatcherBackendChangeEvent) => void) {
      this.#listener = listener;
    }
    onError(listener: (error: Error) => void) {
      this.#errorListener = listener;
    }
    async startWatching(): Promise<void> {
      if (
        mockStartError != null &&
        (mockStartErrorRoots == null ||
          mockStartErrorRoots.includes(this.#root))
      ) {
        throw mockStartError;
      }
      const slowStart = mockSlowStart;
      if (slowStart != null && slowStart.root === this.#root) {
        await slowStart.promise;
      }
      mockStartedBackends.push({
        kind,
        root: this.#root,
        clocks: this.#clocks,
        crawlFed: this.#crawlFed,
        crawledDirectories: this.#crawledDirectories,
        emit: event => this.#listener?.(event),
        emitError: error => this.#errorListener?.(error),
      });
      if (mockLostRoots.includes(this.#root)) {
        this.#listener?.({event: 'lost', relativePath: '', root: this.root});
      }
      if (mockFailingRoots.includes(this.#root)) {
        this.#errorListener?.(new Error('EIO: i/o error'));
      }
    }
    async stopWatching() {
      mockStoppedRoots.push(this.#root);
    }
    getPauseReason(): ?string {
      return null;
    }
  };
}
jest.mock('../watchers/NativeWatcher', () => ({
  __esModule: true,
  default: mockBackendClass('native'),
}));
jest.mock('../watchers/WatchmanWatcher', () => ({
  __esModule: true,
  default: mockBackendClass('watchman'),
}));
jest.mock('../watchers/FallbackWatcher', () => ({
  __esModule: true,
  default: mockBackendClass('fallback'),
}));

const rootDir = path.join(path.sep, 'project');

function crawlResult(canonicalPaths: ReadonlyArray<string>): CrawlResult {
  const changedFiles: FileData = new Map();
  for (const canonicalPath of canonicalPaths) {
    const metadata: FileMetadata = [
      /* mtime */ null,
      /* size */ 0,
      /* visited */ 1,
      /* sha1 */ null,
      /* symlink */ 0,
    ];
    changedFiles.set(canonicalPath, metadata);
  }
  return {changedFiles, removedFiles: new Set<string>()};
}

const rejectWith =
  (message: string): (() => Promise<CrawlResult>) =>
  async () => {
    throw new Error(message);
  };

function watcherOptions(
  useWatchman: boolean,
  crawl?: ?Crawler,
  watch: boolean = false,
): WatcherOptions {
  return {
    abortSignal: new AbortController().signal,
    additionalBasenames: [],
    additionalFiles: [],
    computeSha1: false,
    console: global.console,
    crawl,
    enableSymlinks: false,
    extensions: ['js'],
    healthCheckFilePrefix: '.metro-file-map-health-check',
    ignoreForCrawl: () => false,
    ignorePatternForWatch: /^$/,
    perfLogger: null,
    rootDir,
    roots: [rootDir],
    useWatchman,
    watch,
    watchmanDeferStates: [],
  };
}

function createWatcher(
  useWatchman: boolean,
  crawl?: ?Crawler,
  watch: boolean = false,
): Watcher {
  return new Watcher(watcherOptions(useWatchman, crawl, watch));
}

function emptyState(): CrawlerOptions['previousState'] {
  return {
    clocks: new Map(),
    fileSystem: new TreeFS({
      processFile: () => {
        throw new Error('not implemented');
      },
      rootDir,
    }),
  };
}

beforeEach(() => {
  mockStartedBackends.length = 0;
  mockStoppedRoots.length = 0;
  mockNativeLiveOnStart = true;
  mockNativeSupported = true;
  mockStartError = null;
  mockStartErrorRoots = null;
  mockSlowStart = null;
  mockLostRoots = [];
  mockFailingRoots = [];
  mockWatchmanCrawl.mockReset();
  mockNodeCrawl.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Watcher crawl fallback', () => {
  test('the node crawler runs directly when Watchman is not preferred', async () => {
    const canonicalPath = path.join('src', 'index.js');
    mockNodeCrawl.mockImplementation(async () => crawlResult([canonicalPath]));

    const result = await createWatcher(false).crawl(emptyState());

    expect([...result.changedFiles.keys()]).toEqual([canonicalPath]);
    expect(mockNodeCrawl).toHaveBeenCalledTimes(1);
    expect(mockWatchmanCrawl).not.toHaveBeenCalled();
  });

  test('a failing node crawler propagates, with no retry', async () => {
    mockNodeCrawl.mockImplementation(rejectWith('node crawl failed'));

    await expect(createWatcher(false).crawl(emptyState())).rejects.toThrow(
      'node crawl failed',
    );
    // The retry exists for Watchman only - retrying node with node is pointless.
    expect(mockNodeCrawl).toHaveBeenCalledTimes(1);
  });

  test('a successful Watchman crawl does not touch the node crawler', async () => {
    const canonicalPath = path.join('src', 'index.js');
    mockWatchmanCrawl.mockImplementation(async () =>
      crawlResult([canonicalPath]),
    );

    const result = await createWatcher(true).crawl(emptyState());

    expect([...result.changedFiles.keys()]).toEqual([canonicalPath]);
    expect(mockWatchmanCrawl).toHaveBeenCalledTimes(1);
    expect(mockNodeCrawl).not.toHaveBeenCalled();
  });

  test('a failing Watchman crawl falls back to the node crawler', async () => {
    const canonicalPath = path.join('src', 'index.js');
    mockWatchmanCrawl.mockImplementation(rejectWith('watchman unavailable'));
    mockNodeCrawl.mockImplementation(async () => crawlResult([canonicalPath]));

    const result = await createWatcher(true).crawl(emptyState());

    expect([...result.changedFiles.keys()]).toEqual([canonicalPath]);
    expect(mockNodeCrawl).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
  });

  test('when both crawlers fail, the error names each failure', async () => {
    mockWatchmanCrawl.mockImplementation(rejectWith('watchman unavailable'));
    mockNodeCrawl.mockImplementation(rejectWith('node crawl failed'));

    const thrown = await createWatcher(true)
      .crawl(emptyState())
      .then(
        () => null,
        (error: Error) => error,
      );

    expect(thrown?.message).toContain('Crawler retry failed');
    expect(thrown?.message).toContain('watchman unavailable');
    expect(thrown?.message).toContain('node crawl failed');
  });

  test('the fallback re-crawls with the same options', async () => {
    mockWatchmanCrawl.mockImplementation(rejectWith('watchman unavailable'));
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));

    await createWatcher(true).crawl(emptyState());

    expect(mockNodeCrawl.mock.calls[0][0]).toBe(
      mockWatchmanCrawl.mock.calls[0][0],
    );
  });
});

describe('Watcher backend choice in watch mode', () => {
  const event: WatcherBackendChangeEvent = {
    event: 'touch',
    relativePath: 'index.js',
    root: rootDir,
    metadata: {modifiedTime: 1, size: 1, type: 'f'},
  };

  test('a successful Watchman crawl starts a Watchman backend only on watch()', async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(true, null, true);

    await watcher.crawl(emptyState());
    expect(mockStartedBackends).toEqual([]);

    await watcher.watch(() => {});
    expect(mockStartedBackends.map(b => b.kind)).toEqual(['watchman']);
  });

  test("a Watchman backend's recrawl reaches onChange", async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(true, null, true);
    const onChange = jest.fn<[WatcherBackendChangeEvent], void>();
    jest.spyOn(console, 'error');

    await watcher.crawl(emptyState());
    await watcher.watch(onChange);
    const recrawl: WatcherBackendChangeEvent = {
      event: 'recrawl',
      relativePath: '',
      root: rootDir,
    };
    mockStartedBackends[0].emit(recrawl);

    expect(onChange.mock.calls).toEqual([[recrawl]]);
    expect(console.error).not.toHaveBeenCalled();
  });

  test('recrawls a Watchman root with Watchman, without falling back', async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(true, null, true);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});
    mockWatchmanCrawl.mockClear();

    await watcher.recrawl('', emptyState().fileSystem);
    expect(mockWatchmanCrawl.mock.calls).toEqual([
      [expect.objectContaining({roots: [rootDir], subpath: ''})],
    ]);

    mockWatchmanCrawl.mockImplementationOnce(() =>
      Promise.reject(new Error('Watchman went away')),
    );
    await expect(watcher.recrawl('', emptyState().fileSystem)).rejects.toThrow(
      'Watchman went away',
    );
    expect(mockNodeCrawl).not.toHaveBeenCalled();
    expect(mockStartedBackends.map(b => b.kind)).toEqual(['watchman']);
  });

  test('a Watchman recrawl falls back to the node crawler when not watching', async () => {
    mockWatchmanCrawl.mockImplementation(() =>
      Promise.reject(new Error('Watchman went away')),
    );
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const watcher = createWatcher(true, null, false);

    await watcher.recrawl('', emptyState().fileSystem);

    expect(mockNodeCrawl.mock.calls).toEqual([
      [expect.objectContaining({roots: [rootDir], subpath: ''})],
    ]);
  });

  test('only the initial Watchman backends subscribe since the crawl clocks', async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(true, null, true);

    await watcher.crawl(emptyState());
    await watcher.watch(() => {}, new Map([['', 'c:crawl-clock:1']]));
    const addedRoot = path.join(path.sep, 'other');
    await watcher.watchRoot(addedRoot);

    expect(
      mockStartedBackends.map(b => [b.root, b.clocks && [...b.clocks]]),
    ).toEqual([
      [rootDir, [[rootDir.replaceAll(path.sep, '/'), 'c:crawl-clock:1']]],
      [addedRoot, null],
    ]);
  });

  test('a failing Watchman crawl starts a native backend before the node crawl, and watch() replays its events', async () => {
    mockWatchmanCrawl.mockImplementation(rejectWith('watchman unavailable'));
    mockNodeCrawl.mockImplementation(async () => {
      // The backend is already watching while the node crawler runs.
      expect(mockStartedBackends.map(b => b.kind)).toEqual(['native']);
      mockStartedBackends[0].emit(event);
      return crawlResult([]);
    });
    const watcher = createWatcher(true, null, true);

    await watcher.crawl(emptyState());
    const onChange = jest.fn<[WatcherBackendChangeEvent], void>();
    await watcher.watch(onChange);

    expect(onChange.mock.calls).toEqual([[event]]);
    // No Watchman backend is started - the node crawl has no clock for it.
    expect(mockStartedBackends.map(b => b.kind)).toEqual(['native']);
  });

  test('watch() stops a Watchman backend that starts after close()', async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const abortController = new AbortController();
    const watcher = new Watcher({
      ...watcherOptions(true, null, true),
      abortSignal: abortController.signal,
    });
    await watcher.crawl(emptyState());
    abortController.abort();
    await watcher.close();

    await watcher.watch(() => {});

    expect(mockStartedBackends.map(b => b.kind)).toEqual(['watchman']);
    expect(mockStoppedRoots).toEqual([rootDir]);
  });
});

describe('Watcher with a backend that fails', () => {
  function errnoError(code: string): Error {
    const error = new Error(`${code}: something failed`);
    // $FlowFixMe[prop-missing] - Node's system errors carry a code.
    error.code = code;
    return error;
  }

  test('reports the error as a WatchError for its root, and stops the backend', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    const errors: Array<WatchError> = [];
    watcher.on('error', error => errors.push(error));
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});

    const cause = errnoError('EMFILE');
    mockStartedBackends[0].emitError(cause);

    expect(errors).toHaveLength(1);
    const [error] = errors;
    expect(error).toBeInstanceOf(WatchError);
    expect(error.root).toBe(path.resolve(rootDir));
    expect(error.code).toBe('EMFILE');
    expect(error.cause).toBe(cause);
    expect(error.message).toContain(rootDir);
    expect(error.message).toContain('too many files open');
    expect(mockStoppedRoots).toEqual([rootDir]);
  });

  test.each([
    [
      'opendir(/other/dir) -> Too many open files',
      ['Watchman has run out of open files', 'watchman watch-del-all'],
      ['.watchmanconfig'],
    ],
    [
      'Socket not found',
      ["Usually this happens when watchman isn't running", '.watchmanconfig'],
      ['open files'],
    ],
  ])(
    'explains why a Watchman crawl failed with "%s"',
    async (message, included, excluded) => {
      mockWatchmanCrawl.mockImplementation(async () => {
        throw new Error(message);
      });
      mockNodeCrawl.mockImplementation(async () => crawlResult([]));
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await createWatcher(true).crawl(emptyState());

      expect(warn).toHaveBeenCalledTimes(1);
      const [warning] = warn.mock.calls[0];
      expect(warning).toContain(message);
      for (const text of included) {
        expect(warning).toContain(text);
      }
      for (const text of excluded) {
        expect(warning).not.toContain(text);
      }
      warn.mockRestore();
    },
  );

  test("a WatchError has the code of an error wrapped by the node crawler's", () => {
    const cause = new Error('Failed to read /dir', {
      cause: errnoError('EMFILE'),
    });
    expect(new WatchError(rootDir, cause).code).toBe('EMFILE');
  });

  test('does not start the failed backend again on watch()', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    watcher.on('error', () => {});
    await watcher.crawl(emptyState());
    mockStartedBackends[0].emitError(errnoError('ENOSPC'));
    await watcher.watch(() => {});

    expect(mockStartedBackends).toHaveLength(1);
  });

  test.each([['given at construction'], ['added by watchRoot()']])(
    'stops a backend that fails as it starts only once, for a root %s',
    async rootKind => {
      mockNodeCrawl.mockImplementation(async () => crawlResult([]));
      const otherRoot = path.join(path.sep, 'other');
      const isInitial = rootKind === 'given at construction';
      const watcher = new Watcher({
        ...watcherOptions(false, null, true),
        roots: isInitial ? [rootDir, otherRoot] : [rootDir],
      });
      const errors: Array<WatchError> = [];
      watcher.on('error', error => errors.push(error));
      mockFailingRoots = [otherRoot];
      await watcher.crawl(emptyState());
      await watcher.watch(() => {});
      if (!isInitial) {
        await watcher.watchRoot(otherRoot);
      }

      expect(errors.map(error => error.root)).toEqual([
        path.resolve(otherRoot),
      ]);
      await watcher.close();
      expect(mockStoppedRoots.filter(root => root === otherRoot)).toHaveLength(
        1,
      );
    },
  );

  test('ignores errors once closed', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    const onError = jest.fn();
    watcher.on('error', onError);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});
    await watcher.close();

    mockStartedBackends[0].emitError(errnoError('EIO'));

    expect(onError).not.toHaveBeenCalled();
  });
});

test('Watcher.watchRoot() starts a new backend if the one that lost the root then failed', async () => {
  mockNodeCrawl.mockImplementation(async () => crawlResult([]));
  const watcher = createWatcher(false, null, true);
  watcher.on('error', () => {});
  await watcher.crawl(emptyState());
  await watcher.watch(() => {});
  const [backend] = mockStartedBackends;
  backend.emit({event: 'lost', relativePath: '', root: path.resolve(rootDir)});
  backend.emitError(new Error('EIO'));
  mockBackendsCreated = 0;
  await watcher.watchRoot(rootDir);
  expect(mockBackendsCreated).toBe(1);
});

describe('Watcher with a backend that fails to start', () => {
  test('watchRoot() rejects with its error, and the backend is stopped', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});

    const addedRoot = path.join(path.sep, 'other');
    mockStartError = new Error('ENOENT: no such file or directory');
    await expect(watcher.watchRoot(addedRoot)).rejects.toBe(mockStartError);
    expect(mockStoppedRoots).toEqual([addedRoot]);
  });

  test('crawl() rejects with its error when starting backends before the crawl', async () => {
    mockStartError = new Error('ENOENT: no such file or directory');
    const watcher = createWatcher(false, null, true);
    await expect(watcher.crawl(emptyState())).rejects.toBe(mockStartError);
    expect(mockNodeCrawl).not.toHaveBeenCalled();
  });

  test('watch() rejects with its error without waiting for the other roots, which are stopped once they start', async () => {
    mockWatchmanCrawl.mockImplementation(async () => crawlResult([]));
    const otherRoot = path.join(path.sep, 'other');
    const watcher = new Watcher({
      ...watcherOptions(true, null, true),
      roots: [rootDir, otherRoot],
    });
    await watcher.crawl(emptyState());

    let finishStart = () => {};
    mockSlowStart = {
      root: rootDir,
      promise: new Promise(resolve => {
        finishStart = resolve;
      }),
    };
    mockStartError = new Error('ENOENT: no such file or directory');
    mockStartErrorRoots = [otherRoot];
    await expect(watcher.watch(() => {})).rejects.toBe(mockStartError);
    expect(mockStoppedRoots).toEqual([otherRoot]);

    finishStart();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockStartedBackends.map(b => b.root)).toEqual([rootDir]);
    expect(mockStoppedRoots).toEqual([otherRoot, rootDir]);
  });

  test('crawl() explains a resource limit that stops a backend starting', async () => {
    const error = new Error('EMFILE: too many open files');
    // $FlowFixMe[prop-missing] - Node's system errors carry a code.
    error.code = 'EMFILE';
    mockStartError = error;
    await expect(
      createWatcher(false, null, true).crawl(emptyState()),
    ).rejects.toMatchObject({name: 'WatchError', code: 'EMFILE', cause: error});
  });
});

describe('Watcher.watchRoot() of a root whose watch was lost', () => {
  const addedRoot = path.join(path.sep, 'other');

  test.each([
    ['restarts a native backend', true, []],
    ['stops any other backend, and starts a new one', false, [addedRoot]],
  ])('%s', async (_, nativeSupported, stoppedRoots) => {
    mockNativeSupported = nativeSupported;
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    const onChange = jest.fn<[WatcherBackendChangeEvent], void>();
    await watcher.watch(onChange);
    await watcher.watchRoot(addedRoot);
    const lost: WatcherBackendChangeEvent = {
      event: 'lost',
      relativePath: '',
      root: path.resolve(addedRoot),
    };
    mockStartedBackends[1].emit(lost);
    expect(onChange).toHaveBeenCalledWith(lost);

    await watcher.watchRoot(addedRoot);

    expect(mockStartedBackends.map(b => b.root)).toEqual([
      rootDir,
      addedRoot,
      addedRoot,
    ]);
    expect(mockStoppedRoots).toEqual(stoppedRoots);
    await watcher.close();
    expect(mockStoppedRoots).toEqual([...stoppedRoots, rootDir, addedRoot]);
  });

  test('close() stops a native backend that is yet to be restarted', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});
    mockStartedBackends[0].emit({
      event: 'lost',
      relativePath: '',
      root: path.resolve(rootDir),
    });
    await watcher.close();
    expect(mockStoppedRoots).toEqual([rootDir]);
  });
});

test('Watcher.close() stops a backend that is still starting', async () => {
  mockNodeCrawl.mockImplementation(async () => crawlResult([]));
  const addedRoot = path.join(path.sep, 'other');
  const watcher = createWatcher(false, null, true);
  await watcher.crawl(emptyState());
  await watcher.watch(() => {});
  mockSlowStart = {root: addedRoot, promise: new Promise(() => {})};
  void watcher.watchRoot(addedRoot);
  await watcher.close();
  expect(mockStoppedRoots).toEqual([rootDir, addedRoot]);
});

test('Watcher.watchRoot() does nothing for a root already watched, or once closed', async () => {
  mockNodeCrawl.mockImplementation(async () => crawlResult([]));
  const watcher = createWatcher(false, null, true);
  await watcher.crawl(emptyState());
  await watcher.watch(() => {});
  await watcher.watchRoot(rootDir);
  await watcher.close();
  await watcher.watchRoot(path.join(path.sep, 'other'));
  expect(mockStartedBackends.map(b => b.root)).toEqual([rootDir]);
});

describe('Watcher.unwatchRoot()', () => {
  test('stops only the backend watching that root', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});
    const addedRoot = path.join(path.sep, 'other');
    await watcher.watchRoot(addedRoot);

    await watcher.unwatchRoot(addedRoot);
    expect(mockStoppedRoots).toEqual([addedRoot]);

    await watcher.close();
    expect(mockStoppedRoots).toEqual([addedRoot, rootDir]);
  });
});

describe('Watcher with a backend that is not live on start', () => {
  const healthCheckFilePrefix = '.metro-file-map-health-check';
  let writtenFiles: Array<string>;
  // Health check files are reported only once this many have been written.
  let liveAfterWrites: number;

  beforeEach(() => {
    // Health checks time out, and backends report changes asynchronously
    jest.useRealTimers();
    mockNativeLiveOnStart = false;
    writtenFiles = [];
    liveAfterWrites = 1;
    jest
      .spyOn(fs.promises, 'writeFile')
      .mockImplementation(async (filePath: string) => {
        writtenFiles.push(filePath);
        if (writtenFiles.length < liveAfterWrites) {
          return;
        }
        const backend = mockStartedBackends.find(
          b => b.root === path.dirname(filePath),
        );
        // As a backend reports a change after the file is written
        setImmediate(() =>
          backend?.emit({
            event: 'touch',
            relativePath: path.basename(filePath),
            root: backend.root,
            metadata: {modifiedTime: 1, size: 0, type: 'f'},
          }),
        );
      });
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async () => {});
  });

  afterEach(() => {
    jest.useFakeTimers();
  });

  test('confirms the watch of each root before the crawl', async () => {
    liveAfterWrites = 2;
    let writesBeforeCrawl = 0;
    mockNodeCrawl.mockImplementation(async () => {
      writesBeforeCrawl = writtenFiles.length;
      return crawlResult([]);
    });
    const watcher = createWatcher(false, null, true);
    const warn = jest.spyOn(console, 'warn');

    await watcher.crawl(emptyState());

    // The first health check went unreported, the second was reported.
    expect(writesBeforeCrawl).toBe(2);
    expect(writtenFiles.map(f => path.dirname(f))).toEqual([rootDir, rootDir]);
    expect(
      writtenFiles.every(f =>
        path.basename(f).startsWith(healthCheckFilePrefix),
      ),
    ).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  test('warns, and carries on, if a watch is never confirmed', async () => {
    liveAfterWrites = Infinity;
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    jest.useFakeTimers();
    const watcher = createWatcher(false, null, true);
    const warn = jest.spyOn(console, 'warn');

    const crawled = watcher.crawl(emptyState());
    await jest.advanceTimersByTimeAsync(11000);
    await crawled;

    expect(mockNodeCrawl).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        `Could not confirm that ${rootDir} is being watched`,
      ),
    );
  });

  test('confirms the watch of a root added later', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    await watcher.watch(() => {});
    writtenFiles = [];

    const addedRoot = path.join(path.sep, 'other');
    await watcher.watchRoot(addedRoot);

    expect(writtenFiles.map(f => path.dirname(f))).toEqual([addedRoot]);
  });

  test('prepareCrawl() starts and confirms the watch, which the crawl then uses', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);

    await watcher.prepareCrawl();

    expect(mockStartedBackends.map(b => b.root)).toEqual([rootDir]);
    expect(writtenFiles.map(f => path.dirname(f))).toEqual([rootDir]);
    expect(mockNodeCrawl).not.toHaveBeenCalled();

    await watcher.crawl(emptyState());

    // Neither started nor confirmed again
    expect(mockStartedBackends).toHaveLength(1);
    expect(writtenFiles).toHaveLength(1);
    expect(mockNodeCrawl).toHaveBeenCalledTimes(1);
  });

  test('a backend that is live on start is not checked', async () => {
    mockNativeLiveOnStart = true;
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);

    await watcher.crawl(emptyState());

    expect(writtenFiles).toEqual([]);
  });
});

describe('Watcher with FallbackWatcher and the node crawler', () => {
  beforeEach(() => {
    mockNativeSupported = false;
  });

  test('watches what the crawl lists, instead of walking the roots', async () => {
    const src = path.join(rootDir, 'src');
    mockNodeCrawl.mockImplementation(async (options, crawlWatchers) => {
      // Started, and watching the root, before the crawl
      expect(mockStartedBackends.map(b => [b.kind, b.crawlFed])).toEqual([
        ['fallback', true],
      ]);
      expect(crawlWatchers).toHaveLength(1);
      crawlWatchers?.[0]?.onDirectory(src);
      return crawlResult([]);
    });
    const watcher = createWatcher(false, null, true);

    await watcher.crawl(emptyState());

    expect(mockStartedBackends[0].crawledDirectories).toEqual([src]);
  });

  test("gives each root's crawl its own watcher when a root before it is lost", async () => {
    const missing = path.join(path.sep, 'missing');
    const otherRoot = path.join(path.sep, 'other');
    const otherSrc = path.join(otherRoot, 'src');
    mockLostRoots = [missing];
    mockNodeCrawl.mockImplementation(async (options, crawlWatchers) => {
      expect(crawlWatchers).toHaveLength(3);
      expect(crawlWatchers?.[1]).toBeNull();
      crawlWatchers?.[2]?.onDirectory(otherSrc);
      return crawlResult([]);
    });
    const watcher = new Watcher({
      ...watcherOptions(false, null, true),
      roots: [rootDir, missing, otherRoot],
    });

    await watcher.crawl(emptyState());

    expect(
      mockStartedBackends.map(b => [b.root, b.crawledDirectories]),
    ).toEqual([
      [rootDir, []],
      [missing, []],
      [otherRoot, [otherSrc]],
    ]);
  });

  test('a scoped recrawl is not reported to the watcher', async () => {
    mockNodeCrawl.mockImplementation(async () => crawlResult([]));
    const watcher = createWatcher(false, null, true);
    await watcher.crawl(emptyState());
    mockNodeCrawl.mockClear();

    await watcher.recrawl(
      'src',
      new TreeFS({
        processFile: () => {
          throw new Error('not implemented');
        },
        rootDir,
      }),
    );

    expect(mockNodeCrawl.mock.calls).toEqual([[expect.any(Object)]]);
  });

  test('with a custom crawler, the watcher walks the roots itself', async () => {
    const watcher = createWatcher(false, async () => crawlResult([]), true);

    await watcher.crawl(emptyState());

    expect(mockStartedBackends.map(b => [b.kind, b.crawlFed])).toEqual([
      ['fallback', false],
    ]);
  });
});

describe('Watcher crawl option', () => {
  const stubCrawler =
    (canonicalPaths: ReadonlyArray<string>): Crawler =>
    async () =>
      crawlResult(canonicalPaths);

  test('crawls with the supplied crawler instead of the built-ins', async () => {
    const canonicalPath = path.join('src', 'index.js');

    const result = await createWatcher(
      true,
      stubCrawler([canonicalPath]),
    ).crawl(emptyState());

    expect([...result.changedFiles.keys()]).toEqual([canonicalPath]);
    expect(mockWatchmanCrawl).not.toHaveBeenCalled();
    expect(mockNodeCrawl).not.toHaveBeenCalled();
  });

  test('passes the standard crawler options through', async () => {
    const crawl = jest.fn<[CrawlerOptions], Promise<CrawlResult>>(
      stubCrawler([]),
    );

    await createWatcher(true, crawl).crawl(emptyState());

    const options = crawl.mock.calls[0][0];
    expect(options).toMatchObject({
      computeSha1: false,
      extensions: ['js'],
      rootDir,
      roots: [rootDir],
    });
    expect(typeof options.ignore).toBe('function');
    expect(typeof options.onStatus).toBe('function');
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(options.previousState.fileSystem).toBeDefined();
  });

  test.each([
    ['posix', '/project', 'src/nested', '/project/src/nested'],
    ['posix', '/project', '../store/lib', '/store/lib'],
    ['win32', 'C:\\project', 'src\\nested', 'C:\\project\\src\\nested'],
    // A directory on another drive
    ['win32', 'C:\\project', '..\\..\\D:\\store\\lib', 'D:\\store\\lib'],
  ])(
    'is also used for a scoped recrawl (%s, root %s), of subpath %s at %s',
    async (platform, root, subpath, absolutePath) => {
      jest.resetModules();
      jest.doMock('node:path', () => {
        const actualPath = jest.requireActual<{
          posix: unknown,
          win32: unknown,
        }>('node:path');
        return platform === 'win32' ? actualPath.win32 : actualPath.posix;
      });
      const {Watcher: PlatformWatcher} = require('../Watcher');
      const crawl = jest.fn<[CrawlerOptions], Promise<CrawlResult>>(
        stubCrawler([]),
      );

      await new PlatformWatcher({
        ...watcherOptions(true, crawl),
        rootDir: root,
        roots: [root],
      }).recrawl(subpath, emptyState().fileSystem);

      expect(crawl).toHaveBeenCalledTimes(1);
      expect(crawl.mock.calls[0][0]).toMatchObject({
        roots: [absolutePath],
        subpath,
      });
    },
  );

  test('failures are fatal, with no fallback to the node crawler', async () => {
    // Falling back would silently crawl the real filesystem, which is exactly
    // what a supplied crawler exists to avoid.
    const crawl: Crawler = rejectWith('crawler exploded');

    await expect(
      createWatcher(true, crawl).crawl(emptyState()),
    ).rejects.toThrow('crawler exploded');
    expect(mockNodeCrawl).not.toHaveBeenCalled();
  });
});
