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

import createWebsocketServer from '../createWebsocketServer';
import EventEmitter from 'node:events';

jest.useRealTimers();

class MockSocket extends EventEmitter {
  close: JestMockFn<[number], void> = jest.fn();
}

const flushPromises = () => new Promise(resolve => setImmediate(resolve));

describe('createWebsocketServer', () => {
  let socket;

  async function connect(
    wss: ReturnType<typeof createWebsocketServer>,
  ): Promise<void> {
    socket = new MockSocket();
    wss.emit('connection', socket, {url: '/hot'});
    // The server listens to the socket once `onClientConnect` has resolved.
    await flushPromises();
  }

  afterEach(() => {
    // Clears the keep-alive interval.
    socket.emit('close');
  });

  test('passes a rejection from onClientMessage to onClientError and closes the socket', async () => {
    const client = {};
    const error = new Error('test message error');
    const onClientError = jest.fn();
    await connect(
      createWebsocketServer({
        websocketServer: {
          onClientConnect: async () => client,
          onClientMessage: async () => {
            throw error;
          },
          onClientError,
        },
      }),
    );

    socket.emit('message', 'test message');
    await flushPromises();

    expect(onClientError).toHaveBeenCalledWith(client, error);
    expect(socket.close).toHaveBeenCalledWith(1011);
  });

  test('closes the socket when onClientMessage rejects and there is no onClientError', async () => {
    await connect(
      createWebsocketServer({
        websocketServer: {
          onClientConnect: async () => ({}),
          onClientMessage: async () => {
            throw new Error('test message error');
          },
        },
      }),
    );

    socket.emit('message', 'test message');
    await flushPromises();

    expect(socket.close).toHaveBeenCalledWith(1011);
  });
});
