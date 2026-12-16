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
import type {
  WatchmanClockResponse,
  WatchmanSubscribeResponse,
  WatchmanWatchResponse,
} from 'fb-watchman';

import WatchmanWatcher from '../WatchmanWatcher';
import watchman from 'fb-watchman';
import EventEmitter from 'node:events';
import fs from 'node:fs';

class MockClient extends EventEmitter {
  command: JestMockFn<ReadonlyArray<$FlowFixMe>, unknown> = jest.fn();
  end: JestMockFn<[], void> = jest.fn();
}
const mockClient = new MockClient();

const cmdCallback = <T>(err: ?Error, result: Partial<T>): void => {
  expect(mockClient.command.mock.lastCall[1]).toEqual(expect.any(Function));
  mockClient.command.mock.lastCall[1](err, result);
};

// Convenience function to write paths with posix separators but convert them
// to system separators, and prepend a mock drive letter to absolute paths on
// Windows.
const p: (filePath: string) => string = filePath =>
  process.platform === 'win32'
    ? filePath.replaceAll('/', '\\').replace(/^\\/, 'C:\\')
    : filePath;

// Format a posix path as a Watchman-native path on the current platform, i.e.,
// on Windows, drive letters on absolute paths, but posix-style separators.
// This should be used for mocking Watchman *output*.
const wp: (filePath: string) => string = filePath =>
  process.platform === 'win32' ? filePath.replace(/^\//, 'C:/') : filePath;

jest.mock('fb-watchman', () => ({
  Client: jest.fn().mockImplementation(() => mockClient),
}));

describe('WatchmanWatcher', () => {
  beforeEach(() => {
    jest.spyOn(fs, 'accessSync').mockReturnValue(undefined);
  });

  afterEach(() => {
    mockClient.removeAllListeners();
  });

  test('initializes with watch-project, clock, subscribe', () => {
    const watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
      ignored: null,
      included: {
        extensions: new Set(['js']),
        basenames: new Set(),
        basenamePrefixes: [],
        paths: new Set(),
      },
      watchmanDeferStates: ['busy'],
    });
    let isSettled = false;
    const startPromise = watchmanWatcher
      .startWatching()
      .finally(() => (isSettled = true));

    expect(mockClient.command).toHaveBeenCalledWith(
      ['watch-project', p('/project/subdir/js')],
      expect.any(Function),
    );
    cmdCallback<WatchmanWatchResponse>(null, {
      watch: wp('/project'),
      relative_path: wp('subdir/js'),
    });

    expect(mockClient.command).toHaveBeenCalledWith(
      ['clock', p('/project'), {sync_timeout: 10000}],
      expect.any(Function),
    );
    cmdCallback<WatchmanClockResponse>(null, {
      clock: 'c:1629095304.251049',
    });

    expect(mockClient.command).toHaveBeenCalledWith(
      [
        'subscribe',
        p('/project'),
        watchmanWatcher.subscriptionName,
        {
          defer: ['busy'],
          empty_on_fresh_instance: true,
          fields: ['name', 'exists', 'new', 'type', 'size', 'mtime_ms'],
          relative_root: p('subdir/js'),
          since: 'c:1629095304.251049',
        },
      ],
      expect.any(Function),
    );

    // Promise should not settle until we get a subscribe response.
    expect(isSettled).toBe(false);

    cmdCallback<WatchmanSubscribeResponse>(null, {});

    // Return to assert promise resolves, not rejects
    return startPromise;
  });

  test('subscribes since a supplied clock instead of fetching a fresh one', () => {
    const watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
      ignored: null,
      included: {
        extensions: new Set(['js']),
        basenames: new Set(),
        basenamePrefixes: [],
        paths: new Set(),
      },
      watchmanDeferStates: ['busy'],
      clocks: new Map([[wp('/project'), 'c:crawl-clock:1']]),
    });
    const startPromise = watchmanWatcher.startWatching();

    cmdCallback<WatchmanWatchResponse>(null, {
      watch: wp('/project'),
      relative_path: wp('subdir/js'),
    });

    // With a clock for the watch root, there's no need for a `clock` command -
    // the subscription is made `since` the supplied clock directly.
    expect(mockClient.command).toHaveBeenLastCalledWith(
      [
        'subscribe',
        p('/project'),
        watchmanWatcher.subscriptionName,
        {
          defer: ['busy'],
          empty_on_fresh_instance: true,
          fields: ['name', 'exists', 'new', 'type', 'size', 'mtime_ms'],
          relative_root: p('subdir/js'),
          since: 'c:crawl-clock:1',
        },
      ],
      expect.any(Function),
    );

    cmdCallback<WatchmanSubscribeResponse>(null, {});
    return startPromise;
  });

  test('fetches a fresh clock when no supplied clock matches the watch root', () => {
    const watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
      ignored: null,
      included: {
        extensions: new Set(['js']),
        basenames: new Set(),
        basenamePrefixes: [],
        paths: new Set(),
      },
      watchmanDeferStates: ['busy'],
      clocks: new Map([[wp('/other'), 'c:crawl-clock:1']]),
    });
    const startPromise = watchmanWatcher.startWatching();

    cmdCallback<WatchmanWatchResponse>(null, {
      watch: wp('/project'),
      relative_path: wp('subdir/js'),
    });

    expect(mockClient.command).toHaveBeenLastCalledWith(
      ['clock', p('/project'), {sync_timeout: 10000}],
      expect.any(Function),
    );
    cmdCallback<WatchmanClockResponse>(new Error('sync failed'), {
      clock: '',
    });
    expect(mockClient.command).toHaveBeenLastCalledWith(
      ['clock', p('/project')],
      expect.any(Function),
    );
    cmdCallback<WatchmanClockResponse>(null, {
      clock: 'c:fresh-clock:1',
    });

    expect(mockClient.command).toHaveBeenLastCalledWith(
      [
        'subscribe',
        p('/project'),
        watchmanWatcher.subscriptionName,
        {
          defer: ['busy'],
          empty_on_fresh_instance: true,
          fields: ['name', 'exists', 'new', 'type', 'size', 'mtime_ms'],
          relative_root: p('subdir/js'),
          since: 'c:fresh-clock:1',
        },
      ],
      expect.any(Function),
    );

    cmdCallback<WatchmanSubscribeResponse>(null, {});
    return startPromise;
  });

  describe('change handling', () => {
    let watchmanWatcher: WatchmanWatcher;
    beforeEach(async () => {
      watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
        ignored: null,
        included: {
          extensions: new Set(['js']),
          basenames: new Set(),
          basenamePrefixes: [],
          paths: new Set(),
        },
        watchmanDeferStates: ['busy'],
      });
      const startPromise = watchmanWatcher.startWatching();
      cmdCallback<WatchmanWatchResponse>(null, {
        watch: wp('/project'),
        relative_path: wp('subdir/js'),
      });
      cmdCallback<WatchmanClockResponse>(null, {
        clock: 'c:123',
      });
      cmdCallback<WatchmanSubscribeResponse>(null, {
        'asserted-states': [],
      });
      return startPromise;
    });

    test('calls back onFileEvent when client emits subscription events', () => {
      const handler = jest.fn();
      watchmanWatcher.onFileEvent(handler);
      mockClient.emit('subscription', {
        since: 'c:123',
        unilateral: true,
        is_fresh_instance: false,
        files: [
          {
            name: 'Foo.js',
            type: 'f',
            exists: true,
            new: false,
            mtime_ms: 1,
            size: 10,
          },
        ],
        clock: 'c:124',
        root: '/project',
        subscription: watchmanWatcher.subscriptionName,
      });
      expect(handler).toHaveBeenCalledWith({
        event: 'touch',
        relativePath: p('Foo.js'),
        root: p('/project/subdir/js'),
        clock: [p('/project'), 'c:124'],
        metadata: expect.any(Object),
      });
    });

    test('reports its root lost, and nothing more, when Watchman cancels the subscription', () => {
      const handler = jest.fn();
      watchmanWatcher.onFileEvent(handler);
      // As Watchman sends when the watch root is deleted.
      mockClient.emit('subscription', {
        root: '/project',
        subscription: watchmanWatcher.subscriptionName,
        unilateral: true,
        canceled: true,
      });
      mockClient.emit('subscription', {
        is_fresh_instance: false,
        files: [{name: 'Foo.js', type: 'f', exists: false}],
        clock: 'c:125',
        subscription: watchmanWatcher.subscriptionName,
      });
      expect(handler.mock.calls).toEqual([
        [{event: 'lost', relativePath: '', root: p('/project/subdir/js')}],
      ]);
    });

    test('reports a fresh instance as a recrawl of the root', () => {
      const handler = jest.fn();
      watchmanWatcher.onFileEvent(handler);
      // With `empty_on_fresh_instance`, Watchman sends no files.
      mockClient.emit('subscription', {
        unilateral: true,
        is_fresh_instance: true,
        files: [],
        clock: 'c:200',
        root: '/project',
        subscription: watchmanWatcher.subscriptionName,
      });
      expect(handler.mock.calls).toEqual([
        [
          {
            event: 'recrawl',
            relativePath: '',
            root: p('/project/subdir/js'),
            clock: [p('/project'), 'c:200'],
          },
        ],
      ]);
    });
  });

  describe('getPauseReason', () => {
    let watchmanWatcher: WatchmanWatcher;
    let startPromise: Promise<void>;

    beforeEach(async () => {
      watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
        ignored: null,
        included: {
          extensions: new Set(['js']),
          basenames: new Set(),
          basenamePrefixes: [],
          paths: new Set(),
        },
        watchmanDeferStates: ['busy'],
      });
      startPromise = watchmanWatcher.startWatching();
      cmdCallback<WatchmanWatchResponse>(null, {
        watch: wp('/project'),
        relative_path: wp('subdir/js'),
      });
      cmdCallback<WatchmanClockResponse>(null, {
        clock: 'c:123',
      });
    });

    afterEach(() => {
      return startPromise;
    });

    test('subscribe response is initially deferred', () => {
      cmdCallback<WatchmanSubscribeResponse>(null, {
        'asserted-states': ['busy'],
      });
      expect(watchmanWatcher.getPauseReason()).toMatch(/busy/);
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-leave': 'busy',
      });
      expect(watchmanWatcher.getPauseReason()).toBe(null);
    });

    test('unknown states are ignored', () => {
      cmdCallback<WatchmanSubscribeResponse>(null, {
        'asserted-states': [],
      });
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-enter': 'unknown-state',
      });
      expect(watchmanWatcher.getPauseReason()).toBe(null);
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-enter': 'busy',
      });
      expect(watchmanWatcher.getPauseReason()).toMatch(/busy/);
    });

    test('known states are reported and cleared', () => {
      cmdCallback<WatchmanSubscribeResponse>(null, {
        'asserted-states': [],
      });
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-enter': 'busy',
      });
      expect(watchmanWatcher.getPauseReason()).toMatch(/busy/);
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-leave': 'busy',
      });
      expect(watchmanWatcher.getPauseReason()).toBe(null);
    });

    test('missing asserted-states in subscribe response', () => {
      cmdCallback<WatchmanSubscribeResponse>(null, {});
      expect(watchmanWatcher.getPauseReason()).toBe(null);
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-enter': 'busy',
      });
      // We don't know the original states, so don't attempt to report states.
      expect(watchmanWatcher.getPauseReason()).toBe(null);
    });

    test('empty asserted-states in subscribe response', () => {
      cmdCallback<WatchmanSubscribeResponse>(null, {
        'asserted-states': [],
      });
      expect(watchmanWatcher.getPauseReason()).toBe(null);
      mockClient.emit('subscription', {
        subscription: watchmanWatcher.subscriptionName,
        'state-enter': 'busy',
      });
      expect(watchmanWatcher.getPauseReason()).toMatch(/busy/);
    });
  });

  test('does not ask Watchman to sync a root it cannot write to', () => {
    jest.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('EACCES');
    });
    const watchmanWatcher = new WatchmanWatcher(p('/project'), {
      ignored: null,
      included: {
        extensions: new Set(['js']),
        basenames: new Set(),
        basenamePrefixes: [],
        paths: new Set(),
      },
      watchmanDeferStates: [],
    });
    void watchmanWatcher.startWatching();
    cmdCallback<WatchmanWatchResponse>(null, {watch: wp('/project')});
    expect(mockClient.command).toHaveBeenLastCalledWith(
      ['clock', p('/project')],
      expect.any(Function),
    );
  });

  describe('when the connection to Watchman is lost', () => {
    let clients: Array<MockClient>;
    let watchmanWatcher: WatchmanWatcher;
    let events: Array<WatcherBackendChangeEvent>;
    let errors: Array<Error>;
    let rootExists: boolean;

    // Answer a client's latest command.
    const respond = <T>(client: MockClient, result: Partial<T>) => {
      client.command.mock.lastCall[1](null, result);
    };
    const lastCommand = (client: MockClient) => client.command.mock.lastCall[0];
    // Let a reconnection attempt start, after its delay.
    const runReconnect = async (delayMs: number = 0) => {
      jest.advanceTimersByTime(delayMs);
      await Promise.resolve();
    };
    const flush = async () => {
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
    };
    // Answer watch-project, then subscribe, as Watchman does.
    const subscribe = (client: MockClient) => {
      respond<WatchmanWatchResponse>(client, {
        watch: wp('/project'),
        relative_path: wp('subdir/js'),
      });
      if (lastCommand(client)[0] === 'clock') {
        respond<WatchmanClockResponse>(client, {clock: 'c:1'});
      }
      expect(lastCommand(client)[0]).toBe('subscribe');
      respond<WatchmanSubscribeResponse>(client, {});
    };

    beforeEach(async () => {
      jest.useFakeTimers();
      rootExists = true;
      jest.spyOn(fs.promises, 'stat').mockImplementation(async () => {
        if (!rootExists) {
          throw new Error('ENOENT');
        }
        return {dev: 1n, ino: 1n, birthtimeNs: 1n, isDirectory: () => true};
      });
      clients = [];
      // $FlowFixMe[prop-missing] - jest.fn mocked by jest.mock above
      watchman.Client.mockImplementation(() => {
        const client = new MockClient();
        clients.push(client);
        return client;
      });
      watchmanWatcher = new WatchmanWatcher(p('/project/subdir/js'), {
        ignored: null,
        included: null,
        watchmanDeferStates: [],
      });
      events = [];
      errors = [];
      watchmanWatcher.onFileEvent(event => {
        events.push(event);
      });
      watchmanWatcher.onError(error => {
        errors.push(error);
      });
      const started = watchmanWatcher.startWatching();
      subscribe(clients[0]);
      await started;
    });

    afterEach(async () => {
      await watchmanWatcher.stopWatching();
      jest.useRealTimers();
      jest.restoreAllMocks();
      // $FlowFixMe[prop-missing] - jest.fn mocked by jest.mock above
      watchman.Client.mockImplementation(() => mockClient);
    });

    test.each([
      ['ends', (client: MockClient) => client.emit('end')],
      [
        'errors',
        (client: MockClient) => client.emit('error', new Error('ECONNRESET')),
      ],
    ])(
      'reconnects at once when it %s, and subscribes since the last clock seen',
      async (_, loseConnection) => {
        clients[0].emit('subscription', {
          subscription: watchmanWatcher.subscriptionName,
          is_fresh_instance: false,
          files: [],
          clock: 'c:2',
        });

        loseConnection(clients[0]);
        expect(clients[0].end).toHaveBeenCalled();
        await runReconnect();

        expect(clients).toHaveLength(2);
        respond<WatchmanWatchResponse>(clients[1], {
          watch: wp('/project'),
          relative_path: wp('subdir/js'),
        });
        // No fresh clock: changes since the last one seen are reported.
        expect(lastCommand(clients[1])).toEqual([
          'subscribe',
          p('/project'),
          watchmanWatcher.subscriptionName,
          expect.objectContaining({since: 'c:2'}),
        ]);
        respond<WatchmanSubscribeResponse>(clients[1], {});
        await flush();

        expect(events).toEqual([]);
        expect(errors).toEqual([]);
      },
    );

    describe('when a new directory is reported', () => {
      const reportFile = (type: 'd' | 'f') =>
        clients[0].emit('subscription', {
          subscription: watchmanWatcher.subscriptionName,
          is_fresh_instance: false,
          files: [
            {name: 'new', exists: true, new: true, type, size: 0, mtime_ms: 1},
          ],
          clock: 'c:2',
        });
      const poisonedError = (failedPath: string) =>
        new Error(
          'A non-recoverable condition has triggered.  Watchman needs your ' +
            'help!\nThe triggering condition was at timestamp=1797114689: ' +
            `opendir(${failedPath}) -> Too many open files\nAll requests ` +
            'will continue to fail with this message until you resolve',
        );

      test('reports an error if Watchman failed to watch it', () => {
        reportFile('d');
        expect(lastCommand(clients[0])).toEqual(['clock', p('/project')]);
        const error = poisonedError(wp('/project/subdir/js/new'));
        clients[0].command.mock.lastCall[1](error);
        expect(errors).toEqual([error]);
      });

      test('warns once if Watchman failed to watch another root', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        for (let i = 0; i < 2; i++) {
          reportFile('d');
          clients[0].command.mock.lastCall[1](
            poisonedError(wp('/project-2/dir')),
          );
        }
        expect(errors).toEqual([]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toContain(
          'Watchman has run out of open files',
        );
        warn.mockRestore();
      });

      test('ignores success, and errors of the connection', () => {
        reportFile('d');
        clients[0].command.mock.lastCall[1](null, {clock: 'c:3'});
        reportFile('d');
        clients[0].command.mock.lastCall[1](
          new Error('The watchman connection was closed'),
        );
        expect(errors).toEqual([]);
      });

      test('sends no command for a new file', () => {
        const commandCount = clients[0].command.mock.calls.length;
        reportFile('f');
        expect(clients[0].command).toHaveBeenCalledTimes(commandCount);
      });
    });

    test('ignores events from a client it has stopped using', async () => {
      clients[0].emit('end');
      clients[0].emit('error', new Error('late'));
      await runReconnect();
      expect(clients).toHaveLength(2);
      expect(errors).toEqual([]);
    });

    test('resumes since the clock of the last result, not of a state', async () => {
      const deferStates = new WatchmanWatcher(p('/project/subdir/js'), {
        ignored: null,
        included: null,
        watchmanDeferStates: ['hg.update'],
      });
      const started = deferStates.startWatching();
      subscribe(clients[1]);
      await started;
      const emit = (event: {[key: string]: unknown}) =>
        clients[1].emit('subscription', {
          ...event,
          subscription: deferStates.subscriptionName,
          is_fresh_instance: false,
        });
      emit({files: [], clock: 'c:2'});
      // Changes made during the state are deferred until it ends.
      emit({'state-enter': 'hg.update', clock: 'c:3'});

      clients[1].emit('end');
      await runReconnect();
      respond<WatchmanWatchResponse>(clients[2], {
        watch: wp('/project'),
        relative_path: wp('subdir/js'),
      });
      expect(lastCommand(clients[2])[3].since).toBe('c:2');
      await deferStates.stopWatching();
    });

    test('retries with backoff, then reports the error', async () => {
      clients[0].emit('end');
      const delays = [0, 1000, 2000, 4000, 8000];
      let lastError = new Error('unreachable');
      for (const [attempt, delay] of delays.entries()) {
        await runReconnect(delay);
        expect(clients).toHaveLength(attempt + 2);
        lastError = new Error(`attempt ${attempt} failed`);
        clients[attempt + 1].emit('error', lastError);
        await flush();
        expect(errors).toEqual(attempt < delays.length - 1 ? [] : [lastError]);
      }
      await runReconnect(60000);
      expect(clients).toHaveLength(delays.length + 1);
    });

    test('backs off from a connection that is lost as soon as it is made', async () => {
      const delays = [0, 1000, 2000, 4000, 8000];
      for (const [attempt, delay] of delays.entries()) {
        clients[attempt].emit('end');
        expect(clients).toHaveLength(attempt + 1);
        await runReconnect(delay);
        expect(clients).toHaveLength(attempt + 2);
        subscribe(clients[attempt + 1]);
        await flush();
      }
      expect(errors).toEqual([]);

      clients[delays.length].emit('end');
      expect(errors).toHaveLength(1);
    });

    test('reconnects at once again after a connection that lasted', async () => {
      for (let i = 0; i < 10; i++) {
        clients[i].emit('end');
        await runReconnect();
        expect(clients).toHaveLength(i + 2);
        subscribe(clients[i + 1]);
        await flush();
        jest.advanceTimersByTime(10000);
      }
      expect(errors).toEqual([]);
    });

    test('resumes after a failed attempt', async () => {
      clients[0].emit('end');
      await runReconnect();
      clients[1].emit('error', new Error('ECONNREFUSED'));
      await flush();
      await runReconnect(1000);
      respond<WatchmanWatchResponse>(clients[2], {
        watch: wp('/project'),
        relative_path: wp('subdir/js'),
      });
      expect(lastCommand(clients[2])[0]).toBe('subscribe');
      expect(lastCommand(clients[2])[3].since).toBe('c:1');
      respond<WatchmanSubscribeResponse>(clients[2], {});
      await flush();
      expect(errors).toEqual([]);
    });

    test('reports the root lost if it was deleted in the meantime', async () => {
      clients[0].emit('end');
      rootExists = false;
      await runReconnect();
      clients[1].command.mock.lastCall[1](
        new Error('No such file or directory'),
      );
      await flush();
      await runReconnect(60000);

      expect(events).toEqual([
        {event: 'lost', relativePath: '', root: p('/project/subdir/js')},
      ]);
      expect(clients).toHaveLength(2);
      expect(errors).toEqual([]);
    });

    test('stops reconnecting once stopped', async () => {
      clients[0].emit('end');
      await watchmanWatcher.stopWatching();
      await runReconnect(60000);
      expect(clients).toHaveLength(1);
      expect(errors).toEqual([]);
    });
  });
});
