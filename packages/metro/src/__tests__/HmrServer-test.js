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

import type {TransformResultDependency} from '../DeltaBundler/types';
import type {Client} from '../HmrServer';
import type {InputConfigT} from 'metro-config';
import type {HmrClientMessage} from 'metro-runtime/src/modules/types';

import DeltaBundler from '../DeltaBundler';
import HmrServer from '../HmrServer';
import IncrementalBundler from '../IncrementalBundler';
import getGraphId from '../lib/getGraphId';
import {mergeConfig} from 'metro-config';
import {posixToSystemPath as p} from 'metro-resolver/private/__tests__/utils';
import EventEmitter from 'node:events';

const {
  getDefaultConfig: {getDefaultValues},
} = require('metro-config');

jest.mock('../lib/transformHelpers', () => ({
  getResolveDependencyFn:
    () => (from: string, to: TransformResultDependency) => {
      if (to.name.includes('MissingEntryPoint')) {
        const {
          UnableToResolveError,
        } = require('../node-haste/DependencyGraph/ModuleResolution');
        // Not `from`: the error reads its origin path, and `/root` exists on
        // Linux.
        throw new UnableToResolveError(
          '/origin/module.js',
          to.name,
          'test resolution error',
        );
      }
      return {
        type: 'sourceFile',
        filePath: `${require('node:path').resolve(from, to.name)}.js`,
      };
    },
}));

jest.mock('../IncrementalBundler');

describe('HmrServer', () => {
  let config;
  let hmrServer;
  let incrementalBundlerMock;
  const getRevisionMock = jest.fn();
  const getRevisionByGraphIdMock = jest.fn();
  let changeEventSource;
  let deltaBundlerMock;
  let mockedGraph;
  let connect;
  let message;
  let id;
  const updateGraphMock = jest.fn();
  const report = jest.fn();

  const hiModule = {
    dependencies: new Map<$FlowFixMe, $FlowFixMe>(),
    inverseDependencies: new Set<$FlowFixMe>(),
    path: p('/root/hi'),
    getSource: () => "alert('hi');",
    output: [
      {
        type: 'js/module',
        data: {
          map: [],
          code: '__d(function() { alert("hi"); });',
          lineCount: 1,
        },
      },
    ],
  };

  const changeHandlerPromises = new Set<$FlowFixMe>();
  async function waitForAllChangeHandlers() {
    const promisesArray = [...changeHandlerPromises];
    changeHandlerPromises.clear();
    await Promise.all(promisesArray);
  }

  async function emitChangeEvent() {
    // TODO: Can we achieve this with less mocking / special-casing?
    jest.useFakeTimers();
    changeEventSource.emit('change');
    jest.runAllTimers();
    jest.useRealTimers();
    await waitForAllChangeHandlers();
  }

  beforeEach(() => {
    mockedGraph = {
      dependencies: new Map<$FlowFixMe, $FlowFixMe>(),
      entryPoint: p('/root/EntryPoint.js'),
      transformOptions: {platform: 'ios'},
    };
    changeHandlerPromises.clear();

    changeEventSource = new EventEmitter();
    deltaBundlerMock = new DeltaBundler(changeEventSource);

    jest
      .spyOn(deltaBundlerMock, 'listen')
      .mockImplementation((graph, callback) => {
        const listener = (...args: Array<$FlowFixMe>) => {
          const promise = callback(...args);
          changeHandlerPromises.add(promise);
          return promise;
        };
        changeEventSource.on('change', listener);

        return () => {
          changeEventSource.removeListener('change', listener);
        };
      });

    getRevisionMock.mockReturnValue(
      Promise.resolve({graph: mockedGraph, id: 'rev0'}),
    );
    getRevisionByGraphIdMock.mockReturnValue(
      Promise.resolve({graph: mockedGraph, id: 'rev0'}),
    );
    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev0',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map(),
        deleted: new Set(),
      },
    });

    report.mockClear();
    config = mergeConfig(getDefaultValues(p('/root')), {
      serializer: {experimentalSerializerHook: () => {}},
      reporter: {update: report},
      transformer: {
        unstable_allowRequireContext: false,
      },
      resolver: {platforms: []},
      watchFolders: [p('/external/node_modules')],
      server: {
        rewriteRequestUrl(requrl) {
          const rewritten = requrl.replace(
            /__REMOVE_THIS_WHEN_REWRITING__/g,
            '',
          );
          if (rewritten !== requrl) {
            return rewritten + '&TEST_URL_WAS_REWRITTEN=true';
          }
          return requrl;
        },
      },
    } as InputConfigT);

    incrementalBundlerMock = new IncrementalBundler(config);
    jest
      .spyOn(incrementalBundlerMock, 'getDeltaBundler')
      .mockImplementation(() => deltaBundlerMock);
    jest
      .spyOn(incrementalBundlerMock, 'getRevision')
      .mockImplementation(getRevisionMock);
    jest
      .spyOn(incrementalBundlerMock, 'getRevisionByGraphId')
      .mockImplementation(getRevisionByGraphIdMock);
    jest
      .spyOn(incrementalBundlerMock, 'updateGraph')
      .mockImplementation(updateGraphMock);
    jest
      .spyOn(incrementalBundlerMock, 'getBundler')
      .mockImplementation(() => {});

    id = config.serializer.createModuleIdFactory();

    hmrServer = new HmrServer<Client>(incrementalBundlerMock, id, config);

    connect = async (
      relativeUrl: string,
      sendFn?: (message: string) => void,
      {baseUrl = 'ws://localhost'}: {baseUrl?: string} = {},
    ) => {
      const absoluteUrl = baseUrl + relativeUrl;
      const client = await hmrServer.onClientConnect(
        absoluteUrl,
        sendFn || jest.fn(),
      );
      await message(
        client,
        {
          type: 'register-entrypoints',
          entryPoints: [absoluteUrl],
        },
        sendFn,
      );
      return client;
    };

    message = async (
      client: Client,
      message: HmrClientMessage,
      sendFn?: (message: string) => void,
    ) => {
      await hmrServer.onClientMessage(
        client,
        JSON.stringify(message),
        sendFn || jest.fn(),
      );
    };
  });

  test('attributes logs to the entry point of each connected client', async () => {
    const ios = await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=ios&app=dev.example.ios',
    );
    const android = await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=android&app=dev.example.android',
    );

    const unidentified = await hmrServer.onClientConnect(
      'ws://localhost/hot',
      jest.fn(),
    );

    await message(ios, {
      type: 'register-entrypoints',
      entryPoints: ['http://localhost/split.bundle?platform=ios'],
    });

    for (const [client, app, platform] of [
      [ios, 'dev.example.ios', 'ios'] as [Client, string, string],
      [android, 'dev.example.android', 'android'] as [Client, string, string],
      [unidentified, null, null] as [Client, null, null],
    ]) {
      await message(client, {type: 'log', level: 'error', data: ['Oops']});
      expect(report).toHaveBeenLastCalledWith({
        type: 'client_log',
        level: 'error',
        data: ['Oops'],
        mode: undefined,
        app,
        platform,
      });
    }
  });

  test('attributes logs sent before registration completes', async () => {
    const client = await hmrServer.onClientConnect(
      'ws://localhost/hot',
      jest.fn(),
    );

    // React Native sends buffered logs straight after `register-entrypoints`,
    // without waiting for `bundle-registered`.
    const registration = message(client, {
      type: 'register-entrypoints',
      entryPoints: [
        'ws://localhost/hot?bundleEntry=EntryPoint.js&platform=ios&app=dev.example.ios',
      ],
    });
    await message(client, {type: 'log', level: 'error', data: ['Early']});

    expect(report).toHaveBeenLastCalledWith({
      type: 'client_log',
      level: 'error',
      data: ['Early'],
      mode: undefined,
      app: 'dev.example.ios',
      platform: 'ios',
    });
    await registration;
  });

  test('should retrieve the correct graph from the incremental bundler (graphId)', async () => {
    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios');

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/root/EntryPoint.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should send an error message for an entry point without a protocol', async () => {
    const sendMessage = jest.fn();

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage, {
      baseUrl: '',
    });

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
    expect(messages).toMatchObject([
      {type: 'error', body: {type: 'InternalError'}},
    ]);
    expect(report).toHaveBeenCalledWith({
      type: 'bundling_error',
      error: expect.any(Error),
    });
    expect(messages[0].body.message).toContain(
      report.mock.calls[0][0].error.message,
    );
  });

  test('should retrieve for non standard protocols', async () => {
    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', undefined, {
      baseUrl: 'foo://localhost',
    });

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/root/EntryPoint.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should retrieve the correct graph when there are extra params', async () => {
    await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=ios&unusedExtraParam=42',
    );

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/root/EntryPoint.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should rewrite URLs before retrieving the graph', async () => {
    await connect(
      '/hot?bundleEntry=Entry__REMOVE_THIS_WHEN_REWRITING__Point.js&platform=ios',
    );

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/root/EntryPoint.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test.each([
    [
      'a normal URL',
      'http://localhost/EntryPoint.bundle?platform=ios&dev=true',
    ],
    [
      'a JSC-safe URL',
      'http://localhost/EntryPoint.bundle//&platform=ios&dev=true',
    ],
  ])(
    'should register an entry point given %s',
    async (_label, entryPointUrl) => {
      const rewriteRequestUrl = jest.spyOn(config.server, 'rewriteRequestUrl');
      const sendMessage = jest.fn();
      const client = await hmrServer.onClientConnect(
        'ws://localhost/hot',
        sendMessage,
      );
      await message(
        client,
        {type: 'register-entrypoints', entryPoints: [entryPointUrl]},
        sendMessage,
      );

      expect(rewriteRequestUrl).toHaveBeenCalledWith(
        'http://localhost/EntryPoint.bundle?platform=ios&dev=true',
      );
      expect(getRevisionByGraphIdMock).toHaveBeenLastCalledWith(
        getGraphId(
          p('/root/EntryPoint.js'),
          {
            customTransformOptions: {},
            dev: true,
            minify: false,
            platform: 'ios',
            type: 'module',
            unstable_transformProfile: 'default',
          },
          {
            shallow: false,
            lazy: false,
            unstable_allowRequireContext: false,
            resolverOptions: {
              dev: true,
            },
          },
        ),
      );

      sendMessage.mockReset();
      updateGraphMock.mockResolvedValue({
        revision: {id: 'rev1', graph: mockedGraph},
        delta: {
          added: new Map(),
          modified: new Map([[hiModule.path, hiModule]]),
          deleted: new Set(),
        },
      });
      await emitChangeEvent();

      const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
      expect(messages).toMatchObject([
        {type: 'update-start'},
        {
          type: 'update',
          body: {
            modified: [
              {
                sourceURL:
                  'http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
              },
            ],
          },
        },
        {type: 'update-done'},
      ]);
    },
  );

  test('should not send the loaded modules key of one client to the group', async () => {
    const sendMessage = jest.fn();
    await connect(
      '/EntryPoint.bundle?platform=ios&unstable_loadedModules=key',
      sendMessage,
      {baseUrl: 'http://localhost'},
    );
    sendMessage.mockReset();
    updateGraphMock.mockResolvedValue({
      revision: {id: 'rev1', graph: mockedGraph},
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set(),
      },
    });
    await emitChangeEvent();

    const messages = sendMessage.mock.calls.map(call => call[0]).join('\n');
    expect(messages).toContain('http://localhost/hi.bundle');
    expect(messages).not.toContain('unstable_loadedModules');
  });

  test('should normalize a JSC-safe URL returned by rewriteRequestUrl', async () => {
    jest
      .spyOn(config.server, 'rewriteRequestUrl')
      .mockImplementation(url =>
        url.replace('Entry.bundle?', 'EntryPoint.bundle//&'),
      );

    await connect('/Entry.bundle?platform=ios', undefined, {
      baseUrl: 'http://localhost',
    });

    expect(getRevisionByGraphIdMock).toHaveBeenLastCalledWith(
      getGraphId(
        p('/root/EntryPoint.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should send an error message when the graph cannot be found', async () => {
    const sendMessage = jest.fn();
    getRevisionByGraphIdMock.mockReturnValueOnce(undefined);

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);

    const expectedMessage = `The graph \`${getGraphId(
      p('/root/EntryPoint.js'),
      {
        customTransformOptions: {},
        dev: true,
        minify: false,
        platform: 'ios',
        type: 'module',
        unstable_transformProfile: 'default',
      },
      {
        shallow: false,
        lazy: false,
        unstable_allowRequireContext: false,
        resolverOptions: {
          dev: true,
        },
      },
    )}\` was not found.`;

    const sentErrorMessage = JSON.parse(sendMessage.mock.calls[0][0]);
    expect(sentErrorMessage).toMatchObject({type: 'error'});
    expect(sentErrorMessage.body).toMatchObject({
      type: 'GraphNotFoundError',
      message: expectedMessage,
      errors: [],
    });
  });

  test('should send an error message when an entry point cannot be resolved', async () => {
    const sendMessage = jest.fn();

    await connect(
      '/hot?bundleEntry=MissingEntryPoint.js&platform=ios',
      sendMessage,
    );

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
    expect(messages).toMatchObject([
      {
        type: 'error',
        body: {
          type: 'UnableToResolveError',
          errors: [
            {description: expect.stringContaining('test resolution error')},
          ],
        },
      },
    ]);
    expect(report).toHaveBeenCalledWith({
      type: 'bundling_error',
      error: expect.objectContaining({type: 'UnableToResolveError'}),
    });
  });

  test('should send an error message when the initial build of the graph fails', async () => {
    const sendMessage = jest.fn();
    const transformError = new TransformError('test syntax error');
    getRevisionByGraphIdMock.mockImplementationOnce(() =>
      Promise.reject(transformError),
    );

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
    expect(messages).toMatchObject([
      {
        type: 'error',
        body: {type: 'TransformError', message: 'test syntax error'},
      },
    ]);
    expect(report).toHaveBeenCalledWith({
      type: 'bundling_error',
      error: transformError,
    });
  });

  test('should report a registration error that cannot be formatted', async () => {
    const error = new Error('test error without a stack');
    error.stack = '';
    getRevisionByGraphIdMock.mockImplementationOnce(() =>
      Promise.reject(error),
    );

    await expect(
      connect('/hot?bundleEntry=EntryPoint.js&platform=ios'),
    ).rejects.toThrow();

    expect(report).toHaveBeenCalledWith({type: 'bundling_error', error});
  });

  test('should send an error message when `entryPoints` is not an array', async () => {
    const sendMessage = jest.fn();
    const client = await hmrServer.onClientConnect(
      'ws://localhost/hot',
      sendMessage,
    );

    await hmrServer.onClientMessage(
      client,
      JSON.stringify({
        type: 'register-entrypoints',
        entryPoints: 'http://localhost/EntryPoint.bundle?platform=ios',
      }),
      sendMessage,
    );

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
    expect(messages).toMatchObject([
      {type: 'error', body: {type: 'InternalError'}},
    ]);
    expect(report).toHaveBeenCalledWith({
      type: 'bundling_error',
      error: expect.any(Error),
    });
  });

  test('should register the other entry points when one fails', async () => {
    const sendMessage = jest.fn();
    const client = await hmrServer.onClientConnect(
      'ws://localhost/hot',
      sendMessage,
    );

    await message(
      client,
      {
        type: 'register-entrypoints',
        entryPoints: [
          'http://localhost/MissingEntryPoint.bundle?platform=ios',
          'http://localhost/EntryPoint.bundle?platform=ios',
        ],
      },
      sendMessage,
    );

    const messageTypes = () =>
      sendMessage.mock.calls.map(call => JSON.parse(call[0]).type);
    expect(messageTypes().sort()).toEqual([
      'bundle-registered',
      'error',
      'update',
      'update-done',
      'update-start',
    ]);

    sendMessage.mockReset();
    await emitChangeEvent();

    expect(messageTypes()).toEqual(['update-start', 'update', 'update-done']);
  });

  test('should keep sending updates to other clients when a client errors and then disconnects', async () => {
    const sendMessage = jest.fn();
    const erroredClient = await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=ios',
    );
    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);
    sendMessage.mockReset();

    // A socket emits `close` after `error`.
    hmrServer.onClientError(erroredClient, new Error('test socket error'));
    hmrServer.onClientDisconnect(erroredClient);
    await emitChangeEvent();

    expect(
      sendMessage.mock.calls.map(call => JSON.parse(call[0]).type),
    ).toEqual(['update-start', 'update', 'update-done']);
  });

  test('should stop listening for changes when the last client disconnects', async () => {
    const client = await connect('/hot?bundleEntry=EntryPoint.js&platform=ios');
    const otherClient = await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=ios',
    );
    expect(changeEventSource.listenerCount('change')).toBe(1);

    hmrServer.onClientDisconnect(client);
    expect(changeEventSource.listenerCount('change')).toBe(1);

    hmrServer.onClientDisconnect(otherClient);
    expect(changeEventSource.listenerCount('change')).toBe(0);
  });

  test('should not revive a group whose last client disconnects during an update', async () => {
    const client = await connect('/hot?bundleEntry=EntryPoint.js&platform=ios');

    let finishUpdate = () => {};
    updateGraphMock.mockReturnValueOnce(
      new Promise(resolve => {
        finishUpdate = () =>
          resolve({
            revision: {id: 'rev1', graph: mockedGraph},
            delta: {added: new Map(), modified: new Map(), deleted: new Set()},
          });
      }),
    );
    jest.useFakeTimers();
    changeEventSource.emit('change');
    jest.runAllTimers();
    jest.useRealTimers();

    hmrServer.onClientDisconnect(client);
    finishUpdate();
    await waitForAllChangeHandlers();
    expect(changeEventSource.listenerCount('change')).toBe(0);

    // A client that connects at the updated revision gets a group that listens.
    getRevisionByGraphIdMock.mockReturnValueOnce(
      Promise.resolve({graph: mockedGraph, id: 'rev1'}),
    );
    const sendMessage = jest.fn();
    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);
    expect(changeEventSource.listenerCount('change')).toBe(1);

    sendMessage.mockReset();
    await emitChangeEvent();
    expect(
      sendMessage.mock.calls.map(call => JSON.parse(call[0]).type),
    ).toEqual(['update-start', 'update', 'update-done']);
  });

  test('should send an initial update when a client connects', async () => {
    const sendMessage = jest.fn();

    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev0',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set([p('/root/bye')]),
      },
    });

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));
    expect(messages).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'update',
        body: {
          revisionId: 'rev0',
          added: [],
          modified: [
            {
              module: [
                id(p('/root/hi')),
                '__d(function() { alert("hi"); },' +
                  id(p('/root/hi')) +
                  ',null,"hi",{});\n' +
                  '//# sourceMappingURL=http://localhost/hi.map?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n' +
                  '//# sourceURL=http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n',
              ],
              sourceMappingURL:
                'http://localhost/hi.map?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
              sourceURL:
                'http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
            },
          ],
          deleted: [id(p('/root/bye'))],
        },
      },
      {
        type: 'update-done',
      },
      {
        type: 'bundle-registered',
      },
    ]);
  });

  test('should send the same update to all connected clients', async () => {
    const sendMessage1 = jest.fn();
    const sendMessage2 = jest.fn();

    const client = await connect('/hot?platform=ios', sendMessage1);
    const client2 = await connect('/hot?platform=ios', sendMessage2);

    await message(
      client,
      {
        type: 'register-entrypoints',
        entryPoints: [
          'http://localhost/hot?bundleEntry=EntryPoint.js&platform=ios',
        ],
      },
      sendMessage1,
    );
    await message(
      client2,
      {
        type: 'register-entrypoints',
        entryPoints: [
          'http://localhost/hot?bundleEntry=EntryPoint.js&platform=ios',
        ],
      },
      sendMessage2,
    );

    sendMessage1.mockReset();
    sendMessage2.mockReset();

    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev0',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set([p('/root/bye')]),
      },
    });
    await emitChangeEvent();

    const messages1 = sendMessage1.mock.calls.map(call => JSON.parse(call[0]));
    const messages2 = sendMessage2.mock.calls.map(call => JSON.parse(call[0]));

    expect(messages1).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'update',
        body: {
          revisionId: 'rev0',
          added: [],
          modified: [
            {
              module: [
                id(p('/root/hi')),
                '__d(function() { alert("hi"); },' +
                  id(p('/root/hi')) +
                  ',null,"hi",{});\n' +
                  '//# sourceMappingURL=http://localhost/hi.map?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n' +
                  '//# sourceURL=http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n',
              ],

              sourceURL:
                'http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
              sourceMappingURL:
                'http://localhost/hi.map?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
            },
          ],
          deleted: [id(p('/root/bye'))],
        },
      },
      {
        type: 'update-done',
      },
    ]);
    expect(messages1).toEqual(messages2);
  });

  test('should return the correctly formatted HMR message after a file change', async () => {
    const sendMessage = jest.fn();

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);

    sendMessage.mockReset();

    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev1',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set([p('/root/bye')]),
      },
    });

    await emitChangeEvent();

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));

    expect(messages).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'update',
        body: {
          revisionId: 'rev1',
          added: [],
          modified: [
            {
              module: [
                id(p('/root/hi')),
                '__d(function() { alert("hi"); },' +
                  id(p('/root/hi')) +
                  ',null,"hi",{});\n' +
                  '//# sourceMappingURL=http://localhost/hi.map?platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n' +
                  '//# sourceURL=http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true\n',
              ],
              sourceURL:
                'http://localhost/hi.bundle//&platform=ios&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
            },
          ],
          deleted: [id(p('/root/bye'))],
        },
      },
      {
        type: 'update-done',
      },
    ]);
  });

  test('should propagate extra params to module URLs', async () => {
    const sendMessage = jest.fn();

    await connect(
      '/hot?bundleEntry=EntryPoint.js&platform=ios&unusedExtraParam=42',
      sendMessage,
    );

    sendMessage.mockReset();

    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev1',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set([p('/root/bye')]),
      },
    });

    await emitChangeEvent();

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));

    expect(messages).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'update',
        body: {
          revisionId: 'rev1',
          added: [],
          modified: [
            {
              module: expect.any(Array),
              sourceURL:
                'http://localhost/hi.bundle//&platform=ios&unusedExtraParam=42&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
            },
          ],
          deleted: [id(p('/root/bye'))],
        },
      },
      {
        type: 'update-done',
      },
    ]);
  });

  test('should propagate rewritten URL params to module URLs', async () => {
    const sendMessage = jest.fn();

    await connect(
      '/hot?bundleEntry=Entry__REMOVE_THIS_WHEN_REWRITING__Point.js&platform=ios',
      sendMessage,
    );

    sendMessage.mockReset();

    updateGraphMock.mockResolvedValue({
      revision: {
        id: 'rev1',
        graph: mockedGraph,
      },
      delta: {
        added: new Map(),
        modified: new Map([[hiModule.path, hiModule]]),
        deleted: new Set([p('/root/bye')]),
      },
    });

    await emitChangeEvent();

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));

    expect(messages).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'update',
        body: {
          revisionId: 'rev1',
          added: [],
          modified: [
            {
              module: expect.any(Array),
              sourceURL:
                'http://localhost/hi.bundle//&platform=ios&TEST_URL_WAS_REWRITTEN=true&dev=true&minify=false&modulesOnly=true&runModule=false&shallow=true',
            },
          ],
          deleted: [id(p('/root/bye'))],
        },
      },
      {
        type: 'update-done',
      },
    ]);
  });

  test('should resolve [metro-watchFolders] prefix in entry point', async () => {
    await connect(
      '/hot?bundleEntry=./[metro-watchFolders]/0/expo-router/entry.js&platform=ios',
    );

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/external/node_modules/expo-router/entry.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should resolve [metro-project] prefix in entry point', async () => {
    await connect('/hot?bundleEntry=./[metro-project]/src/App.js&platform=ios');

    expect(getRevisionByGraphIdMock).toBeCalledWith(
      getGraphId(
        p('/root/src/App.js'),
        {
          customTransformOptions: {},
          dev: true,
          minify: false,
          platform: 'ios',
          type: 'module',
          unstable_transformProfile: 'default',
        },
        {
          shallow: false,
          lazy: false,
          unstable_allowRequireContext: false,
          resolverOptions: {
            dev: true,
          },
        },
      ),
    );
  });

  test('should return error messages when there is a transform error', async () => {
    jest.useRealTimers();
    const sendMessage = jest.fn();

    await connect('/hot?bundleEntry=EntryPoint.js&platform=ios', sendMessage);

    sendMessage.mockReset();

    updateGraphMock.mockImplementation(() => {
      const transformError = new TransformError('test syntax error');
      transformError.filename = 'EntryPoint.js';
      transformError.lineNumber = 123;
      throw transformError;
    });

    await emitChangeEvent();

    const messages = sendMessage.mock.calls.map(call => JSON.parse(call[0]));

    expect(messages).toMatchObject([
      {
        type: 'update-start',
      },
      {
        type: 'error',
        body: {
          type: 'TransformError',
          message: 'test syntax error',
          errors: [
            {
              description: 'test syntax error',
              filename: 'EntryPoint.js',
              lineNumber: 123,
            },
          ],
        },
      },
      {
        type: 'update-done',
      },
    ]);
  });
});

class TransformError extends SyntaxError {
  readonly type: string = 'TransformError';
  filename: string | undefined;
}
