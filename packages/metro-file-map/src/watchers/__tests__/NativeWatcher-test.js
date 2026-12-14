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

import type {WatcherBackendChangeEvent} from '../../flow-types';

import NativeWatcher from '../NativeWatcher';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import {join, resolve} from 'node:path';

jest.useRealTimers();

// Absolute on every platform, with a drive letter on Windows, as the watcher
// resolves its root.
const ROOT = resolve('/', 'project');

type Deferred<T> = {
  promise: Promise<T>,
  resolve: (value: T) => void,
  reject: (error: Error) => void,
};

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function fileStat(mtimeMs: number): fs.Stats {
  // $FlowFixMe[incompatible-type] - only the fields NativeWatcher reads
  return {
    isSymbolicLink: () => false,
    isDirectory: () => false,
    isFile: () => true,
    mtime: new Date(mtimeMs),
    size: 42,
  };
}

// An `fs.watch` handle, which can emit 'error'.
class MockFSWatcher extends EventEmitter {
  close() {}
}

function errnoError(code: string): Error {
  const error = new Error(`${code}: something failed`);
  // $FlowFixMe[prop-missing] - Node system errors carry a code
  error.code = code;
  return error;
}

function enoent(): Error {
  const error = new Error('ENOENT: no such file or directory');
  // $FlowFixMe[prop-missing] - Node system errors carry a code
  error.code = 'ENOENT';
  return error;
}

// Run every pending promise continuation, including those queued by others.
const flush = () => new Promise(resolve => setImmediate(resolve));

// The root directory as `stat` reports it, i.e. its identity, or an error.
function directoryStat(ino: number): fs.Stats {
  // $FlowFixMe[incompatible-type] - only the fields read for a bigint stat
  return {isDirectory: () => true, dev: BigInt(1), ino: BigInt(ino)};
}

describe('NativeWatcher', () => {
  let watcher: NativeWatcher;
  let emitFsEvent: (event: string, relativePath: string) => void;
  let pendingStats: Map<string, Deferred<fs.Stats>>;
  let events: Array<WatcherBackendChangeEvent>;
  let rootStat: fs.Stats | Error;
  let watchedPaths: Array<string>;
  let fsWatchers: Array<MockFSWatcher>;

  beforeEach(async () => {
    jest.spyOn(os, 'platform').mockReturnValue('darwin');
    watchedPaths = [];
    fsWatchers = [];
    jest.spyOn(fs, 'watch').mockImplementation((root, _opts, listener) => {
      watchedPaths.push(root);
      emitFsEvent = listener;
      const fsWatcher = new MockFSWatcher();
      fsWatchers.push(fsWatcher);
      return fsWatcher;
    });
    rootStat = directoryStat(1);
    jest.spyOn(fs.promises, 'stat').mockImplementation(async absolutePath => {
      expect(absolutePath).toBe(ROOT);
      if (rootStat instanceof Error) {
        throw rootStat;
      }
      return rootStat;
    });
    pendingStats = new Map();
    jest.spyOn(fs.promises, 'lstat').mockImplementation(absolutePath => {
      const stat = deferred<fs.Stats>();
      pendingStats.set(String(absolutePath), stat);
      return stat.promise;
    });

    watcher = new NativeWatcher(ROOT, {
      included: null,
      ignored: null,
    });
    events = [];
    watcher.onFileEvent(event => {
      events.push(event);
    });
    await watcher.startWatching();
  });

  afterEach(async () => {
    await watcher.stopWatching();
    jest.restoreAllMocks();
  });

  function settleStat(relativePath: string, result: fs.Stats | Error): void {
    const stat = pendingStats.get(join(ROOT, relativePath));
    if (stat == null) {
      throw new Error(`No lstat pending for ${relativePath}`);
    }
    if (result instanceof Error) {
      stat.reject(result);
    } else {
      stat.resolve(result);
    }
  }

  test('emits events in the order fs.watch reported them, however their stats settle', async () => {
    emitFsEvent('rename', join('app', 'moved-in', 'file.js'));
    emitFsEvent('rename', join('app', 'moved-in'));
    emitFsEvent('change', join('app', 'other.js'));

    // All stats start immediately, before any has settled.
    expect([...pendingStats.keys()]).toEqual([
      join(ROOT, 'app', 'moved-in', 'file.js'),
      join(ROOT, 'app', 'moved-in'),
      join(ROOT, 'app', 'other.js'),
    ]);

    // Settle in reverse order. Nothing can be emitted until the first settles.
    settleStat(join('app', 'other.js'), fileStat(1000));
    settleStat(join('app', 'moved-in'), enoent());
    await flush();
    expect(events).toEqual([]);

    settleStat(join('app', 'moved-in', 'file.js'), enoent());
    await flush();
    expect(events).toEqual([
      {
        event: 'delete',
        relativePath: join('app', 'moved-in', 'file.js'),
        root: ROOT,
      },
      {event: 'delete', relativePath: join('app', 'moved-in'), root: ROOT},
      {
        event: 'touch',
        relativePath: join('app', 'other.js'),
        root: ROOT,
        metadata: {type: 'f', modifiedTime: 1000, size: 42},
      },
    ]);
  });

  test('an lstat failure requests a recrawl of its directory, in order, without blocking later events', async () => {
    const order: Array<string> = [];
    watcher.onFileEvent(event => {
      order.push(`${event.event}:${event.relativePath}`);
    });
    watcher.onError(error => {
      order.push(`error:${error.message}`);
    });

    emitFsEvent('change', 'first.js');
    emitFsEvent('change', 'second.js');
    emitFsEvent('change', 'third.js');

    settleStat('third.js', fileStat(3000));
    settleStat('second.js', errnoError('EACCES'));
    await flush();
    expect(order).toEqual([]);

    settleStat('first.js', fileStat(1000));
    await flush();
    expect(order).toEqual(['touch:first.js', 'recrawl:', 'touch:third.js']);
  });

  test('an lstat failure in a subdirectory requests a recrawl of that subdirectory', async () => {
    emitFsEvent('change', join('app', 'file.js'));
    settleStat(join('app', 'file.js'), errnoError('EIO'));
    await flush();
    expect(events).toEqual([
      {event: 'recrawl', relativePath: 'app', root: ROOT},
    ]);
  });

  test('an lstat failure is reported once its directory has been recrawled repeatedly', async () => {
    const errors: Array<Error> = [];
    watcher.onError(error => {
      errors.push(error);
    });
    const lastError = errnoError('EIO');
    for (let i = 0; i < 4; i++) {
      emitFsEvent('change', `file${i}.js`);
      settleStat(`file${i}.js`, i < 3 ? errnoError('EIO') : lastError);
    }
    await flush();
    expect(events.map(event => event.event)).toEqual([
      'recrawl',
      'recrawl',
      'recrawl',
    ]);
    expect(errors).toEqual([lastError]);
  });

  test('reports an entry under a path replaced by a file as deleted', async () => {
    emitFsEvent('change', join('was-a-dir', 'file.js'));
    settleStat(join('was-a-dir', 'file.js'), errnoError('ENOTDIR'));
    await flush();
    expect(events).toEqual([
      {event: 'delete', relativePath: join('was-a-dir', 'file.js'), root: ROOT},
    ]);
  });

  describe('when the root watch fails', () => {
    let errors: Array<Error>;

    beforeEach(() => {
      errors = [];
      watcher.onError(error => {
        errors.push(error);
      });
    });

    test('watches the root again, then requests a recrawl of it', async () => {
      fsWatchers[0].emit('error', errnoError('EIO'));
      await flush();
      expect(watchedPaths).toEqual([ROOT, ROOT]);
      expect(events).toEqual([
        {event: 'recrawl', relativePath: '', root: ROOT},
      ]);
      expect(errors).toEqual([]);

      // The new watch reports changes.
      emitFsEvent('change', 'later.js');
      settleStat('later.js', fileStat(1000));
      await flush();
      expect(events).toHaveLength(2);
    });

    test('reports the root lost instead if it is gone', async () => {
      rootStat = enoent();
      fsWatchers[0].emit('error', errnoError('EIO'));
      await flush();
      expect(watchedPaths).toEqual([ROOT]);
      expect(events).toEqual([{event: 'lost', relativePath: '', root: ROOT}]);
    });

    test('reports the error once the root watch has failed repeatedly', async () => {
      for (let i = 0; i < 3; i++) {
        fsWatchers[i].emit('error', errnoError('EIO'));
        await flush();
      }
      const lastError = errnoError('EIO');
      fsWatchers[3].emit('error', lastError);
      await flush();
      expect(watchedPaths).toHaveLength(4);
      expect(errors).toEqual([lastError]);
    });

    test.each([['ENOSPC'], ['EMFILE'], ['ENFILE']])(
      'reports a %s error without watching again',
      async code => {
        const error = errnoError(code);
        fsWatchers[0].emit('error', error);
        await flush();
        expect(watchedPaths).toEqual([ROOT]);
        expect(errors).toEqual([error]);
      },
    );

    test('ignores an error from a handle it has stopped using', async () => {
      fsWatchers[0].emit('error', errnoError('EIO'));
      await flush();
      fsWatchers[0].emit('error', errnoError('EIO'));
      await flush();
      expect(watchedPaths).toEqual([ROOT, ROOT]);
    });
  });

  describe('reports its root lost', () => {
    test('when FSEvents reports a change to the root, and it is gone', async () => {
      rootStat = enoent();
      emitFsEvent('change', 'project');
      await flush();
      expect(events).toEqual([{event: 'lost', relativePath: '', root: ROOT}]);

      // Nothing more is reported.
      emitFsEvent('change', 'later.js');
      settleStat('later.js', fileStat(1000));
      await flush();
      expect(events).toHaveLength(1);
    });

    // FSEvents reports nothing when an ancestor of the root is deleted.
    test('when a periodic check finds it gone', async () => {
      rootStat = enoent();
      await new Promise(resolve => setTimeout(resolve, 1200));
      await flush();
      expect(events).toEqual([{event: 'lost', relativePath: '', root: ROOT}]);
    });

    test('when a directory is moved into its place', async () => {
      rootStat = directoryStat(2);
      emitFsEvent('rename', 'project');
      await flush();
      expect(events).toEqual([{event: 'lost', relativePath: '', root: ROOT}]);
    });

    test('when it is missing at start, without watching it', async () => {
      await watcher.stopWatching();
      watchedPaths = [];
      rootStat = enoent();
      watcher = new NativeWatcher(ROOT, {included: null, ignored: null});
      events = [];
      watcher.onFileEvent(event => {
        events.push(event);
      });
      await watcher.startWatching();
      expect(events).toEqual([{event: 'lost', relativePath: '', root: ROOT}]);
      expect(watchedPaths).toEqual([]);
    });
  });

  test("handles an event named like the root as a child's while the root is unchanged", async () => {
    emitFsEvent('rename', 'project');
    await flush();
    settleStat('project', enoent());
    await flush();
    expect(events).toEqual([
      {event: 'delete', relativePath: 'project', root: ROOT},
    ]);
  });
});

// Exercise the Windows path even while NativeWatcher is restricted to macOS.
describe('NativeWatcher watch roots', () => {
  const ROOT = resolve('/', 'PROJEC~1');
  let watcher: NativeWatcher;

  afterEach(async () => {
    await watcher?.stopWatching();
    jest.restoreAllMocks();
  });

  test('expands a Windows watch root while preserving logical paths', async () => {
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    jest.spyOn(NativeWatcher, 'isSupported').mockReturnValue(true);
    const expandedRoot = resolve('/', 'expanded-project');
    jest.spyOn(fs.realpathSync, 'native').mockReturnValue(expandedRoot);
    jest.spyOn(fs.promises, 'stat').mockResolvedValue(directoryStat(1));
    let report: (event: string, relativePath: string) => void = () => {};
    const watch = jest
      .spyOn(fs, 'watch')
      .mockImplementation((_root, _opts, listener) => {
        report = listener;
        return new MockFSWatcher();
      });
    const lstat = jest
      .spyOn(fs.promises, 'lstat')
      .mockResolvedValue(fileStat(1000));
    watcher = new NativeWatcher(ROOT, {included: null, ignored: null});
    const events: Array<WatcherBackendChangeEvent> = [];
    watcher.onFileEvent(event => {
      events.push(event);
    });

    await watcher.startWatching();
    expect(watch).toHaveBeenCalledWith(
      expandedRoot,
      expect.objectContaining({recursive: true}),
      expect.any(Function),
    );
    report('change', join('nested', 'file.js'));
    await flush();
    expect(lstat).toHaveBeenCalledWith(join(ROOT, 'nested', 'file.js'));
    expect(events).toEqual([
      {
        event: 'touch',
        root: ROOT,
        relativePath: join('nested', 'file.js'),
        metadata: {type: 'f', size: 42, modifiedTime: 1000},
      },
    ]);
  });
});
