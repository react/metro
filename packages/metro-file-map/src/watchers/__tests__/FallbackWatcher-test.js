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

import FallbackWatcher from '../FallbackWatcher';
import {createTempWatchRoot, waitFor} from './helpers';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {basename, join, toNamespacedPath} from 'node:path';

jest.useRealTimers();
jest.setTimeout(10 * 1000);

const {mkdir, rename, rm, writeFile} = fs.promises;
// Captured before any test replaces `fs.watch` or `fs.promises.readdir`.
const {watch: unmockedWatch} = fs;
const {readdir: unmockedReaddir} = fs.promises;

// An `FSWatcher` after it has reported an error: Node closes the handle before
// emitting 'error', so a subsequent `close()` returns early and emits nothing.
class ErroredFSWatcher extends EventEmitter {
  close() {}
}

describe('FallbackWatcher', () => {
  let watchRoot: string;
  let watcher: ?FallbackWatcher;
  let calls: Array<string>;
  let watchFailure: ?{code: string, path: string};
  let watchOverride: ?{path: string, watcher: ErroredFSWatcher};
  // The listener passed to `fs.watch` for each directory, and the directories
  // whose events are withheld from it.
  let listeners: Map<string, (event: string, filename: ?string) => void>;
  let mutedDirs: Set<string>;
  // Every path a watch has reported, muted or not.
  let reportedPaths: Set<string>;

  // On macOS, `fs.watch` starts an FSEvents stream asynchronously, so a watch
  // may miss a change made as soon as it is opened, and report one made just
  // before. Wait until the root's watch reports a probe, by which time it has
  // reported any earlier change.
  const waitUntilRootIsLive = async () => {
    const probe = join(watchRoot, 'live-probe');
    const deadline = Date.now() + 5000;
    for (let i = 0; !reportedPaths.has(probe) && Date.now() < deadline; i++) {
      await writeFile(probe, String(i));
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };

  const indexOfCall = (op: 'watch' | 'readdir', dir: string) =>
    calls.indexOf(`${op}:${dir}`);

  const expectWatchedBeforeListed = (dir: string) => {
    expect(indexOfCall('watch', dir)).toBeGreaterThanOrEqual(0);
    expect(indexOfCall('watch', dir)).toBeLessThan(indexOfCall('readdir', dir));
  };

  // As Metro does, include only some files, so that a directory or symlink
  // isn't included by name.
  const createJsWatcher = () =>
    new FallbackWatcher(watchRoot, {
      included: {
        extensions: new Set(['js']),
        basenames: new Set(),
        basenamePrefixes: [],
        paths: new Set(),
      },
      ignored: null,
      watchmanDeferStates: [],
    });

  beforeEach(async () => {
    watchRoot = await createTempWatchRoot('Fallback', false);
    calls = [];
    watchFailure = null;
    watchOverride = null;
    listeners = new Map();
    mutedDirs = new Set();
    reportedPaths = new Set();

    const {watch} = fs;
    jest.spyOn(fs, 'watch').mockImplementation((dir, options, listener) => {
      calls.push(`watch:${String(dir)}`);
      const override = watchOverride;
      if (override != null && dir === override.path) {
        watchOverride = null;
        return override.watcher;
      }
      const failure = watchFailure;
      if (failure != null && dir === failure.path) {
        const error = new Error(`Cannot watch path '${String(dir)}'.`);
        // $FlowFixMe[prop-missing] code
        error.code = failure.code;
        // $FlowFixMe[prop-missing] syscall
        error.syscall = 'watch';
        throw error;
      }
      listeners.set(String(dir), listener);
      return watch(dir, options, (event, filename) => {
        if (filename != null) {
          reportedPaths.add(join(String(dir), String(filename)));
        }
        if (!mutedDirs.has(String(dir))) {
          listener(event, filename);
        }
      });
    });
    const {readdir} = fs.promises;
    jest.spyOn(fs.promises, 'readdir').mockImplementation((dir, ...args) => {
      calls.push(`readdir:${String(dir)}`);
      return readdir(dir, ...args);
    });

    watcher = new FallbackWatcher(watchRoot, {
      included: null,
      ignored: null,
      watchmanDeferStates: [],
    });
  });

  afterEach(async () => {
    await watcher?.stopWatching();
    jest.restoreAllMocks();
    // Some tests move the root away.
    await rm(watchRoot, {force: true, recursive: true});
    await rm(watchRoot + '-moved', {force: true, recursive: true});
  });

  test('reports its root lost, without watching it, when it is missing at start', async () => {
    const missingRoot = join(watchRoot, 'missing');
    const missingWatcher = new FallbackWatcher(missingRoot, {
      included: null,
      ignored: null,
      watchmanDeferStates: [],
    });
    const events: Array<WatcherBackendChangeEvent> = [];
    missingWatcher.onFileEvent(event => {
      events.push(event);
    });
    await missingWatcher.startWatching();
    expect(events).toEqual([
      {event: 'lost', relativePath: '', root: missingRoot},
    ]);
    expect(calls).toEqual([]);
  });

  test('does not open new watches when a startup read finishes after stopping', async () => {
    const child = join(watchRoot, 'child');
    mutedDirs.add(watchRoot);
    await mkdir(child);
    let releaseRead = () => {};
    const reading = new Promise(resolve => (releaseRead = resolve));
    jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(async (dir, ...args) => {
        calls.push(`readdir:${String(dir)}`);
        const entries = await unmockedReaddir(dir, ...args);
        if (dir === watchRoot) {
          await reading;
        }
        return entries;
      });
    const starting = watcher?.startWatching();
    await waitFor(() => indexOfCall('readdir', watchRoot) >= 0);

    await watcher?.stopWatching();
    releaseRead();
    await starting;

    expect(indexOfCall('watch', child)).toBe(-1);
  });

  // A file written into a directory after it has been listed but before it is
  // watched is reported by neither the listing nor any subsequent event, and is
  // missed until the next full crawl. This is how installing a package against
  // a running server loses files: https://github.com/expo/expo/issues/48950
  describe('watches each directory before listing it', () => {
    test('during the initial crawl', async () => {
      await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});

      await watcher?.startWatching();

      for (const dir of ['', 'a', join('a', 'b')]) {
        expectWatchedBeforeListed(join(watchRoot, dir));
      }
    });

    test('for a directory created while watching', async () => {
      await watcher?.startWatching();
      await waitUntilRootIsLive();
      calls = [];

      const nested = join(watchRoot, 'new', 'nested');
      await mkdir(nested, {recursive: true});
      await writeFile(join(nested, 'file.js'), '');
      await waitFor(() => indexOfCall('readdir', nested) >= 0);

      for (const dir of [join(watchRoot, 'new'), nested]) {
        expectWatchedBeforeListed(dir);
      }
    });
  });

  test('starts without stat-ing what it finds', async () => {
    await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});
    await writeFile(join(watchRoot, 'a', 'file.js'), '');
    await fs.promises.symlink('file.js', join(watchRoot, 'a', 'link.js'));
    // Windows reports a directory as changed when it is listed. Withhold those
    // events, whose handling stats the directory.
    for (const dir of ['', 'a', join('a', 'b')]) {
      mutedDirs.add(join(watchRoot, dir));
    }
    const lstat = jest.spyOn(fs.promises, 'lstat');

    await watcher?.startWatching();

    // Types come from the listings
    expect(lstat).not.toHaveBeenCalled();
    expectWatchedBeforeListed(join(watchRoot, 'a', 'b'));
  });

  // A directory's type comes from its parent's listing, so it may be replaced
  // before it is visited, eg by a package manager. Its parent's watch reports
  // the replacement.
  test('starts past a directory replaced by a file before it is listed', async () => {
    await mkdir(join(watchRoot, 'a'));
    jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(async (dir, ...args) => {
        const entries = await unmockedReaddir(dir, ...args);
        if (String(dir) === watchRoot) {
          await rm(join(watchRoot, 'a'), {recursive: true});
          await writeFile(join(watchRoot, 'a'), '');
        }
        return entries;
      });

    // Without an error listener, as Metro runs it
    await expect(watcher?.startWatching()).resolves.toBeUndefined();
  });

  // Every watch is live once `startWatching` resolves, Windows included.
  // Skipped on macOS, where `fs.watch` starts FSEvents streams asynchronously
  // (FallbackWatcher isn't used there).
  (process.platform === 'darwin' ? test.skip : test)(
    'reports changes made as soon as it has started',
    async () => {
      const dirs = Array.from({length: 20}, (_, i) => join(watchRoot, `d${i}`));
      for (const dir of dirs) {
        await mkdir(dir);
      }
      const touched = new Set<string>();
      watcher?.onFileEvent(event => {
        if (event.event === 'touch' && event.metadata?.type === 'f') {
          touched.add(event.relativePath);
        }
      });

      await watcher?.startWatching();
      for (const dir of dirs) {
        await writeFile(join(dir, 'file.js'), '');
      }

      await waitFor(() => touched.size === dirs.length);
      expect(touched).toEqual(
        new Set(dirs.map((_, i) => join(`d${i}`, 'file.js'))),
      );
    },
  );

  // A watch we cannot establish - one directory over the inotify limit, say -
  // must not cost us the files under it, which would silently truncate the
  // file map.
  test.each([
    ['ENOSPC', 1],
    ['ENOENT', 0],
    ['EACCES', 0],
  ])(
    'crawls past a directory it cannot watch (%s)',
    async (code, expectedErrors) => {
      await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});
      watchFailure = {code, path: join(watchRoot, 'a')};
      // Only the crawl watches `a`. On macOS, the root's watch may report the
      // creation of `a`, and walking it from there tries to watch it again.
      mutedDirs.add(watchRoot);
      const errors: Array<Error> = [];
      watcher?.onError(error => {
        errors.push(error);
      });

      await expect(watcher?.startWatching()).resolves.toBeUndefined();

      expect(errors).toHaveLength(expectedErrors);
      for (const dir of ['a', join('a', 'b')]) {
        expect(
          indexOfCall('readdir', join(watchRoot, dir)),
        ).toBeGreaterThanOrEqual(0);
      }
    },
  );

  test('reports the deletion of a directory it cannot watch', async () => {
    await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});
    await writeFile(join(watchRoot, 'a', 'b', 'file.js'), '');
    watchFailure = {code: 'ENOSPC', path: join(watchRoot, 'a')};
    watcher = createJsWatcher();
    watcher.onError(() => {});
    const events: Array<string> = [];
    watcher?.onFileEvent(event => {
      events.push(`${event.event}:${event.relativePath}`);
    });
    await watcher?.startWatching();
    await waitUntilRootIsLive();

    await rm(join(watchRoot, 'a'), {recursive: true});

    // The file map removes everything under it
    await waitFor(() => events.includes('delete:a'));
    expect(events).toContain('delete:a');
  });

  // As npm replaces a linked package with a copy. The file map holds the
  // symlink, so it must reconcile the path.
  test('requests a recrawl of a symlink replaced by a directory', async () => {
    const link = join(watchRoot, 'link');
    await mkdir(join(watchRoot, 'target'));
    await fs.promises.symlink(join(watchRoot, 'target'), link, 'junction');
    watcher = createJsWatcher();
    // Report the change only once the swap is complete. On macOS, the root's
    // watch may also report the setup's changes after it starts.
    mutedDirs.add(watchRoot);
    await watcher?.startWatching();
    const events: Array<WatcherBackendChangeEvent> = [];
    watcher?.onFileEvent(event => {
      events.push(event);
    });
    // A junction on Windows, which is removed as a directory
    await (
      process.platform === 'win32' ? fs.promises.rmdir : fs.promises.unlink
    )(link);
    await mkdir(link);
    await writeFile(join(link, 'file.js'), '');
    listeners.get(watchRoot)?.('rename', 'link');

    await waitFor(() => events.some(event => event.event === 'recrawl'));
    expect(events).toContainEqual({
      event: 'recrawl',
      relativePath: 'link',
      root: watchRoot,
    });
  });

  // As `ln -sfn` does. The file map holds the symlink, so it must be told of
  // the new target.
  test('reports a symlink retargeted in place', async () => {
    const link = join(watchRoot, 'link');
    await mkdir(join(watchRoot, 'a'));
    await mkdir(join(watchRoot, 'b'));
    await fs.promises.symlink(join(watchRoot, 'a'), link, 'junction');
    watcher = createJsWatcher();
    await watcher?.startWatching();
    const events: Array<WatcherBackendChangeEvent> = [];
    watcher?.onFileEvent(event => {
      events.push(event);
    });
    // Report the change only once the swap is complete
    mutedDirs.add(watchRoot);
    // A junction on Windows, which is removed as a directory
    await (
      process.platform === 'win32' ? fs.promises.rmdir : fs.promises.unlink
    )(link);
    await fs.promises.symlink(join(watchRoot, 'b'), link, 'junction');
    listeners.get(watchRoot)?.('rename', 'link');

    await waitFor(() => events.some(event => event.relativePath === 'link'));
    expect(events).toContainEqual({
      event: 'touch',
      relativePath: 'link',
      root: watchRoot,
      metadata: expect.objectContaining({type: 'l'}),
    });
  });

  test('ignores directory changes while crawling a newly moved-in directory', async () => {
    watcher = createJsWatcher();
    await watcher?.startWatching();
    const events: Array<string> = [];
    watcher?.onFileEvent(event => {
      events.push(`${event.event}:${event.relativePath}`);
    });
    const movedIn = join(watchRoot, 'moved-in');
    mutedDirs.add(watchRoot);
    mutedDirs.add(movedIn);
    await mkdir(movedIn);
    await writeFile(join(movedIn, 'file.js'), '');

    let releaseCrawl: () => void = () => {};
    const crawlGate = new Promise<void>(resolve => {
      releaseCrawl = resolve;
    });
    let crawlStarted = false;
    const readdir = jest
      .spyOn(fs.promises, 'readdir')
      .mockImplementation(async (dir, ...args) => {
        if (String(dir) === movedIn && !crawlStarted) {
          crawlStarted = true;
          await crawlGate;
        }
        return unmockedReaddir(dir, ...args);
      });

    try {
      listeners.get(watchRoot)?.('rename', 'moved-in');
      await waitFor(() => crawlStarted);
      listeners.get(watchRoot)?.('change', 'moved-in');
      await writeFile(join(watchRoot, 'probe.js'), '');
      listeners.get(watchRoot)?.('rename', 'probe.js');
      await waitFor(() => events.includes('touch:probe.js'));
    } finally {
      releaseCrawl();
    }
    const movedFileEvent = `touch:${join('moved-in', 'file.js')}`;
    await waitFor(() => events.includes(movedFileEvent));

    expect(events).toContain('touch:moved-in');
    expect(events).not.toContain('recrawl:moved-in');
    expect(
      readdir.mock.calls.filter(([dir]) => String(dir) === movedIn),
    ).toHaveLength(1);
  });

  // A busy thread pool can resolve the stat of a change after a later change
  // to the same path has been reported.
  test('reports only the latest of successive changes to a file', async () => {
    const file = join(watchRoot, 'file.js');
    await writeFile(file, '');
    watcher = createJsWatcher();
    await watcher?.startWatching();
    const events: Array<string> = [];
    watcher?.onFileEvent(event => {
      events.push(`${event.event}:${event.relativePath}`);
    });
    mutedDirs.add(watchRoot);
    const staleStat = await fs.promises.lstat(file);
    let releaseStaleStat: () => void = () => {};
    const {lstat} = fs.promises;
    jest
      .spyOn(fs.promises, 'lstat')
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            releaseStaleStat = () => resolve(staleStat);
          }),
      )
      .mockImplementation(lstat);

    listeners.get(watchRoot)?.('change', 'file.js');
    await rm(file);
    listeners.get(watchRoot)?.('rename', 'file.js');
    await waitFor(() => events.includes('delete:file.js'));
    releaseStaleStat();
    // Reported after anything from the stale change would be
    mutedDirs.delete(watchRoot);
    await writeFile(join(watchRoot, 'probe.js'), '');
    await waitFor(() => events.includes('touch:probe.js'));

    expect(events.filter(event => event.endsWith(':file.js'))).toEqual([
      'delete:file.js',
    ]);
  });

  // The file map removes everything under a directory reported deleted, so a
  // deletion reported under it afterwards is redundant.
  test('reports nothing under a directory once it is reported deleted', async () => {
    await mkdir(join(watchRoot, 'a'));
    await writeFile(join(watchRoot, 'a', 'file.js'), '');
    watcher = createJsWatcher();
    await watcher?.startWatching();
    const events: Array<string> = [];
    watcher?.onFileEvent(event => {
      events.push(`${event.event}:${event.relativePath}`);
    });
    // Report the deletions in this order: the directory, then its file
    mutedDirs.add(watchRoot);
    mutedDirs.add(join(watchRoot, 'a'));
    await rm(join(watchRoot, 'a'), {recursive: true});
    listeners.get(watchRoot)?.('rename', 'a');
    await waitFor(() => events.includes('delete:a'));
    listeners.get(join(watchRoot, 'a'))?.('rename', 'file.js');
    // Reported after anything from the file's deletion would be
    mutedDirs.delete(watchRoot);
    await writeFile(join(watchRoot, 'probe.js'), '');
    await waitFor(() => events.includes('touch:probe.js'));

    expect(events).toContain('delete:a');
    expect(events).not.toContain(`delete:${join('a', 'file.js')}`);
  });

  describe('fed by a crawl', () => {
    beforeEach(() => {
      watcher = new FallbackWatcher(watchRoot, {
        crawlFed: true,
        included: null,
        ignored: /ignored/,
        watchmanDeferStates: [],
      });
    });

    test('watches only what the crawl reports', async () => {
      await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});
      await mkdir(join(watchRoot, 'ignored', 'c'), {recursive: true});
      await watcher?.startWatching();
      expect(calls).toEqual([`watch:${watchRoot}`]);

      const crawlWatcher = watcher?.getCrawlWatcher();
      crawlWatcher?.onDirectory(join(watchRoot, 'a'));
      crawlWatcher?.onDirectory(join(watchRoot, 'ignored'));
      crawlWatcher?.onDirectory(join(watchRoot, 'ignored', 'c'));

      expect(calls).toEqual([
        `watch:${watchRoot}`,
        `watch:${join(watchRoot, 'a')}`,
      ]);
    });

    // end() may be called while the crawl is still listing directories
    test('watches nothing once stopped', async () => {
      await mkdir(join(watchRoot, 'a', 'b'), {recursive: true});
      await watcher?.startWatching();
      const crawlWatcher = watcher?.getCrawlWatcher();
      await watcher?.stopWatching();
      calls = [];

      crawlWatcher?.onDirectory(join(watchRoot, 'a'));
      await crawlWatcher?.onSkippedDirectory(join(watchRoot, 'a'));

      expect(calls.filter(call => call.startsWith('watch:'))).toEqual([]);
    });
  });

  describe('after a directory watcher errors', () => {
    let erroredWatcher: ErroredFSWatcher;

    beforeEach(async () => {
      await mkdir(join(watchRoot, 'a'));
      erroredWatcher = new ErroredFSWatcher();
      watchOverride = {path: join(watchRoot, 'a'), watcher: erroredWatcher};
      await watcher?.startWatching();
      await waitUntilRootIsLive();
      erroredWatcher.emit('error', fsError('ENOENT', join(watchRoot, 'a')));
    });

    test('stopWatching resolves', async () => {
      await expect(
        Promise.race([
          watcher?.stopWatching().then(() => 'stopped'),
          new Promise(resolve => setTimeout(resolve, 1000, 'timed out')),
        ]),
      ).resolves.toBe('stopped');
    });

    // The directory is replaced before we process the change, so we never see
    // it missing and there is no deletion to clear the old watch.
    test('watches a directory replaced at the same path', async () => {
      calls = [];
      fs.rmSync(join(watchRoot, 'a'), {recursive: true});
      fs.mkdirSync(join(watchRoot, 'a'));
      fs.writeFileSync(join(watchRoot, 'a', 'file.js'), '');

      await waitFor(() => indexOfCall('readdir', join(watchRoot, 'a')) >= 0);
      expectWatchedBeforeListed(join(watchRoot, 'a'));
    });

    // Entries registered under the old directory may be gone or changed.
    test('requests a recrawl of a directory replaced at the same path', async () => {
      const events: Array<WatcherBackendChangeEvent> = [];
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      fs.rmSync(join(watchRoot, 'a'), {recursive: true});
      fs.mkdirSync(join(watchRoot, 'a'));

      await waitFor(() => events.some(event => event.event === 'recrawl'));
      expect(events).toContainEqual({
        event: 'recrawl',
        relativePath: 'a',
        root: watchRoot,
      });
    });
  });

  // A failed watch may have missed changes. With the setup's own changes
  // possibly reported late on macOS, these tests check what is watched rather
  // than that nothing else is recrawled.
  describe('when a directory watcher fails', () => {
    let erroredWatcher: ErroredFSWatcher;
    let events: Array<WatcherBackendChangeEvent>;
    let errors: Array<Error>;

    beforeEach(async () => {
      await mkdir(join(watchRoot, 'a'));
      erroredWatcher = new ErroredFSWatcher();
      watchOverride = {path: join(watchRoot, 'a'), watcher: erroredWatcher};
      events = [];
      errors = [];
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      watcher?.onError(error => {
        errors.push(error);
      });
      await watcher?.startWatching();
      await waitUntilRootIsLive();
      calls = [];
    });

    test('watches the directory again, then requests a recrawl of it', async () => {
      erroredWatcher.emit('error', fsError('EIO', join(watchRoot, 'a')));

      await waitFor(() => events.some(event => event.event === 'recrawl'));
      expect(indexOfCall('watch', join(watchRoot, 'a'))).toBe(0);
      expect(events).toContainEqual({
        event: 'recrawl',
        relativePath: 'a',
        root: watchRoot,
      });
      expect(errors).toEqual([]);
    });

    const recrawlsOf = (relativePath: string) =>
      events.filter(
        event =>
          event.event === 'recrawl' && event.relativePath === relativePath,
      ).length;

    test('reports the error once the directory has failed repeatedly', async () => {
      for (let i = 1; i <= 3; i++) {
        erroredWatcher.emit('error', fsError('EIO', join(watchRoot, 'a')));
        await waitFor(() => recrawlsOf('a') >= i);
      }
      const lastError = fsError('EIO', join(watchRoot, 'a'));
      erroredWatcher.emit('error', lastError);

      expect(errors).toEqual([lastError]);
    });

    test('recovers again if the new watch fails while it is recovering', async () => {
      const dir = join(watchRoot, 'a');
      const secondWatcher = new ErroredFSWatcher();
      watchOverride = {path: dir, watcher: secondWatcher};
      // Fail as soon as it's listened to, before the recovery lists anything.
      secondWatcher.once('newListener', () => {
        process.nextTick(() =>
          secondWatcher.emit('error', fsError('EIO', dir)),
        );
      });
      erroredWatcher.emit('error', fsError('EIO', dir));

      await waitFor(
        () => calls.filter(call => call === `watch:${dir}`).length === 2,
      );
      await waitFor(() => recrawlsOf('a') > 0);
      await writeFile(join(dir, 'later.js'), '');
      await waitFor(() =>
        events.some(event => event.relativePath === join('a', 'later.js')),
      );
      expect(errors).toEqual([]);
    });

    test.each([['ENOSPC'], ['EMFILE'], ['ENFILE']])(
      'reports a %s error without watching again',
      async code => {
        const error = fsError(code, join(watchRoot, 'a'));
        erroredWatcher.emit('error', error);

        expect(errors).toEqual([error]);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(indexOfCall('watch', join(watchRoot, 'a'))).toBe(-1);
      },
    );
  });

  describe('when an entry cannot be read', () => {
    let events: Array<WatcherBackendChangeEvent>;
    let errors: Array<Error>;
    let unreadable: string;

    beforeEach(async () => {
      await mkdir(join(watchRoot, 'a'));
      events = [];
      errors = [];
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      watcher?.onError(error => {
        errors.push(error);
      });
      await watcher?.startWatching();
      await waitUntilRootIsLive();
      unreadable = join(watchRoot, 'a', 'b', 'unreadable.js');
      const {lstat} = fs.promises;
      jest
        .spyOn(fs.promises, 'lstat')
        .mockImplementation((filePath, ...args) =>
          filePath === unreadable
            ? Promise.reject(fsError('EIO', unreadable))
            : lstat(filePath, ...args),
        );
    });

    // Recrawl events are debounced, so count the listings of the directory
    // to see how many times it was recovered.
    const listingsOf = (dir: string) =>
      calls.filter(call => call === `readdir:${dir}`).length;

    test('recovers its directory once, however many events report it', async () => {
      const dir = join(watchRoot, 'a', 'b');
      await mkdir(dir);
      await waitFor(() => listeners.has(dir));
      // Only the events below report the file.
      mutedDirs.add(dir);
      await writeFile(unreadable, '');
      calls = [];
      // As Linux and Windows report a write, with several events.
      const listener = listeners.get(dir);
      for (let i = 0; i < 4; i++) {
        listener?.('change', 'unreadable.js');
      }

      await waitFor(() => listingsOf(dir) === 1);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(listingsOf(dir)).toBe(1);
      expect(errors).toEqual([]);
    });

    test('recovers a newly found directory it is in', async () => {
      const dir = join(watchRoot, 'a', 'b');
      const outside = join(watchRoot + '-moved', 'b');
      await mkdir(outside, {recursive: true});
      await writeFile(join(outside, 'unreadable.js'), '');
      mutedDirs.add(watchRoot);
      mutedDirs.add(join(watchRoot, 'a'));
      calls = [];
      await rename(outside, dir);
      listeners.get(join(watchRoot, 'a'))?.('rename', 'b');

      // Listed once as it is found, and again to recover it.
      await waitFor(() => listingsOf(dir) === 2);
      expect(errors).toEqual([]);
    });
  });

  test.each([
    ['watches it again, then requests a recrawl of it', false],
    ['reports it lost', true],
  ])(
    'when the root watcher fails and its directory is unchanged or replaced, %s',
    async (_, replaced) => {
      const erroredWatcher = new ErroredFSWatcher();
      watchOverride = {path: watchRoot, watcher: erroredWatcher};
      const events: Array<WatcherBackendChangeEvent> = [];
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      await watcher?.startWatching();
      calls = [];
      if (replaced) {
        await rename(watchRoot, watchRoot + '-moved');
        await mkdir(watchRoot);
      }

      erroredWatcher.emit('error', fsError('EIO', watchRoot));

      const expected = replaced
        ? {event: 'lost', relativePath: '', root: watchRoot}
        : {event: 'recrawl', relativePath: '', root: watchRoot};
      await waitFor(() => events.some(event => event.event === expected.event));
      expect(events).toContainEqual(expected);
      expect(indexOfCall('watch', watchRoot)).toBe(replaced ? -1 : 0);
    },
  );

  // Windows reports a change with no filename when changes to a directory
  // overflow its buffer, so any number of entries under it may have changed.
  describe('when an event does not name the changed entry', () => {
    const emitUnnamedChange = (dir: string) => {
      const listener = listeners.get(dir);
      if (listener == null) {
        throw new Error(`Not watching ${dir}`);
      }
      listener('change', null);
    };

    beforeEach(async () => {
      await mkdir(join(watchRoot, 'a'));
      await writeFile(join(watchRoot, 'a', 'existing.js'), '');
      // Only the unnamed change reports anything. On macOS the root's watcher
      // also sees changes in subdirectories, and may report the setup's changes
      // after it starts.
      mutedDirs.add(watchRoot);
      mutedDirs.add(join(watchRoot, 'a'));
      await watcher?.startWatching();
      calls = [];
    });

    test('requests a recrawl of the directory', async () => {
      const events: Array<WatcherBackendChangeEvent> = [];
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      await writeFile(join(watchRoot, 'a', 'new.js'), '');
      await rm(join(watchRoot, 'a', 'existing.js'));

      emitUnnamedChange(join(watchRoot, 'a'));

      await waitFor(() => events.some(event => event.event === 'recrawl'));
      expect(events).toEqual([
        {event: 'recrawl', relativePath: 'a', root: watchRoot},
      ]);
    });

    test('watches a new directory under it', async () => {
      await mkdir(join(watchRoot, 'a', 'b'));

      emitUnnamedChange(join(watchRoot, 'a'));

      await waitFor(
        () => indexOfCall('readdir', join(watchRoot, 'a', 'b')) >= 0,
      );
      expectWatchedBeforeListed(join(watchRoot, 'a', 'b'));
    });
  });

  // A deleted directory takes the handles of everything under it with it.
  // Windows reports the deletion to the directory's own handle as a 'rename'
  // whose filename is the directory's absolute path, and repeats that report
  // until the handle is closed.
  describe('when a watched directory is deleted', () => {
    // `dist-cache` shares a prefix with `dist` without being inside it.
    const tree = [
      'src',
      join('dist', 'static', 'chunk-a'),
      join('dist', 'static', 'chunk-b'),
      'dist-cache',
    ];
    const everyDir = [
      '',
      'dist',
      'dist-cache',
      join('dist', 'static'),
      join('dist', 'static', 'chunk-a'),
      join('dist', 'static', 'chunk-b'),
      'src',
    ];

    let quietDir: string;
    // Every handle the watcher opened, and whether it has been closed.
    let handles: Array<{dir: string, isClosed: () => boolean}>;
    let events: Array<WatcherBackendChangeEvent>;

    const resolveDir = (relativeDir: string) =>
      relativeDir === '' ? watchRoot : join(watchRoot, relativeDir);
    const dirsOf = (relativeDirs: ReadonlyArray<string>) =>
      relativeDirs.map(resolveDir).sort();
    const openDirs = () =>
      handles
        .filter(handle => !handle.isClosed())
        .map(handle => handle.dir)
        .sort();
    const listenerOf = (relativeDir: string) => {
      const listener = listeners.get(resolveDir(relativeDir));
      if (listener == null) {
        throw new Error(`Not watching ${relativeDir}`);
      }
      return listener;
    };
    const reportOwnDeletion = (relativeDir: string) => {
      listenerOf(relativeDir)(
        'rename',
        toNamespacedPath(resolveDir(relativeDir)),
      );
    };
    const hasEvent = (event: string, relativePath: string) =>
      events.some(
        change =>
          change.event === event && change.relativePath === relativePath,
      );

    beforeEach(async () => {
      for (const dir of tree) {
        await mkdir(join(watchRoot, dir), {recursive: true});
        await writeFile(join(watchRoot, dir, 'entry.js'), '');
      }
      // Every handle watches a quiet directory instead, so that each test
      // decides which report reaches which listener.
      quietDir = await createTempWatchRoot('Fallback', false);
      handles = [];
      events = [];
      jest.spyOn(fs, 'watch').mockImplementation((dir, options, listener) => {
        listeners.set(String(dir), listener);
        const handle = unmockedWatch(quietDir);
        const close = jest.spyOn(handle, 'close');
        handles.push({
          dir: String(dir),
          isClosed: () => close.mock.calls.length > 0,
        });
        return handle;
      });
      watcher?.onFileEvent(event => {
        events.push(event);
      });
      await watcher?.startWatching();
    });

    afterEach(async () => {
      await watcher?.stopWatching();
      await rm(quietDir, {recursive: true});
    });

    test('closes the handle of a directory that reports its own deletion, and every handle beneath it', async () => {
      await rm(join(watchRoot, 'dist'), {recursive: true});

      reportOwnDeletion('dist');

      expect(openDirs()).toEqual(dirsOf(['', 'dist-cache', 'src']));
    });

    test('watches a directory recreated before its old handle reports, and ignores a repeated stale report', async () => {
      const staleListener = listenerOf('dist');
      await rm(join(watchRoot, 'dist'), {recursive: true});
      await mkdir(join(watchRoot, 'dist', 'static', 'chunk-c'), {
        recursive: true,
      });
      await writeFile(
        join(watchRoot, 'dist', 'static', 'chunk-c', 'fresh.js'),
        '',
      );

      staleListener('rename', toNamespacedPath(resolveDir('dist')));

      await waitFor(() =>
        hasEvent('touch', join('dist', 'static', 'chunk-c', 'fresh.js')),
      );
      const rewatched = dirsOf([
        '',
        'dist',
        'dist-cache',
        join('dist', 'static'),
        join('dist', 'static', 'chunk-c'),
        'src',
      ]);
      expect(openDirs()).toEqual(rewatched);

      staleListener('rename', toNamespacedPath(resolveDir('dist')));

      expect(openDirs()).toEqual(rewatched);
    });

    test('closes only its own handle when the root reports its own deletion, and reports the root lost', async () => {
      reportOwnDeletion('');

      expect(openDirs()).toEqual(
        dirsOf(everyDir.filter(relativeDir => relativeDir !== '')),
      );
      await waitFor(() => hasEvent('lost', ''));
    });

    describe('reports the root lost', () => {
      const rootName = () => basename(watchRoot);

      // inotify reports IN_MOVE_SELF and IN_DELETE_SELF under the root's name.
      test('when an event named like the root finds it moved away', async () => {
        await rename(watchRoot, watchRoot + '-moved');
        listenerOf('')('rename', rootName());
        await waitFor(() => hasEvent('lost', ''));
      });

      test('when an event named like the root finds another directory in its place', async () => {
        await rename(watchRoot, watchRoot + '-moved');
        await mkdir(watchRoot);
        listenerOf('')('rename', rootName());
        await waitFor(() => hasEvent('lost', ''));
      });

      // inotify and Windows handles follow a directory moved with an ancestor,
      // and report nothing about it.
      test('when a periodic check finds it moved away, with no event', async () => {
        await rename(watchRoot, watchRoot + '-moved');
        await waitFor(() => hasEvent('lost', ''));
      });

      test('and nothing after it', async () => {
        await rename(watchRoot, watchRoot + '-moved');
        listenerOf('')('rename', rootName());
        await waitFor(() => hasEvent('lost', ''));
        events.length = 0;
        listenerOf('src')('change', 'entry.js');
        await new Promise(resolve => setTimeout(resolve, 200));
        expect(events).toEqual([]);
      });
    });

    test("handles an event named like the root as a child's while the root is unchanged", async () => {
      await writeFile(join(watchRoot, `${basename(watchRoot)}.js`), '');
      await mkdir(join(watchRoot, basename(watchRoot)));
      await writeFile(join(watchRoot, basename(watchRoot), 'child.js'), '');
      listenerOf('')('rename', basename(watchRoot));
      await waitFor(() =>
        hasEvent('touch', join(basename(watchRoot), 'child.js')),
      );
      expect(hasEvent('lost', '')).toBe(false);
    });

    test('closes every handle beneath a directory whose deletion its parent reports', async () => {
      await rm(join(watchRoot, 'dist'), {recursive: true});

      listenerOf('')('rename', 'dist');

      await waitFor(() => hasEvent('delete', 'dist'));
      expect(openDirs()).toEqual(dirsOf(['', 'dist-cache', 'src']));
    });

    test('closes no handle for a deleted file', async () => {
      await rm(join(watchRoot, 'src', 'entry.js'));

      listenerOf('src')('rename', 'entry.js');

      await waitFor(() => hasEvent('delete', join('src', 'entry.js')));
      expect(openDirs()).toEqual(dirsOf(everyDir));
    });
  });
});

function fsError(code: string, path: string): Error {
  const error = new Error(`${code}: ${path}`);
  // $FlowFixMe[prop-missing] code
  error.code = code;
  // $FlowFixMe[prop-missing] syscall
  error.syscall = 'watch';
  return error;
}

class StubWatcher extends EventEmitter {
  close() {
    this.emit('close');
  }
}

// Model the short/long path distinction; this does not exercise libuv.
describe('FallbackWatcher Windows watch path mapping', () => {
  let root: string;
  let watcher: FallbackWatcher;
  let listeners: Map<string, (event: string, filename: string) => void>;
  let events: Array<WatcherBackendChangeEvent>;

  beforeEach(async () => {
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'METRO~1-'));
    await fs.promises.mkdir(path.join(root, 'nested'));
    await fs.promises.writeFile(path.join(root, 'nested', 'file.js'), '');
    listeners = new Map();
    events = [];
    jest.spyOn(fs, 'watch').mockImplementation((dir, options, listener) => {
      listeners.set(String(dir), listener);
      return new StubWatcher();
    });
  });

  afterEach(async () => {
    await watcher?.stopWatching();
    jest.restoreAllMocks();
    await fs.promises.rm(root, {recursive: true, force: true});
  });

  function createWatcher() {
    watcher = new FallbackWatcher(root, {
      ignored: null,
      included: null,
      watchmanDeferStates: [],
    });
    watcher.onFileEvent(event => {
      events.push(event);
    });
  }

  test('expands root and descendant watches while preserving event paths', async () => {
    const longRoot = path.join(path.dirname(root), 'expanded-root');
    jest.spyOn(fs.realpathSync, 'native').mockReturnValue(longRoot);
    createWatcher();
    await watcher.startWatching();
    expect([...listeners.keys()]).toEqual([
      longRoot,
      path.join(longRoot, 'nested'),
    ]);

    listeners.get(path.join(longRoot, 'nested'))?.('change', 'file.js');
    await waitForEvent('touch', path.join('nested', 'file.js'));
    expect(events).toContainEqual({
      event: 'touch',
      root,
      relativePath: path.join('nested', 'file.js'),
      metadata: expect.objectContaining({type: 'f'}),
    });
  });

  async function waitForEvent(event: string, relativePath: string) {
    const deadline = Date.now() + 5000;
    while (
      !events.some(e => e.event === event && e.relativePath === relativePath)
    ) {
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for ${event}: ${relativePath}`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
});
