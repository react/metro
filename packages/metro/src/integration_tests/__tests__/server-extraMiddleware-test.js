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

'use strict';

import type {RunServerOptions, RunServerResult} from '../../..';
import type {ConfigT, InputConfigT, Middleware} from 'metro-config';

const Metro = require('../../..');
const MetroServer = require('../../Server').default;

jest.useRealTimers();
jest.setTimeout(60 * 1000);

// Workaround for https://github.com/nodejs/node/issues/54484:
// Fetch with {Connection: 'close'} to prevent Node reusing connections across tests
const fetchAndClose = (path: string) =>
  fetch(path, {
    headers: {Connection: 'close'},
  });

const BUNDLE_PATH = '/TestBundle.bundle?platform=ios&dev=true&minify=false';

describe('runServer custom middleware', () => {
  let httpServer: ?RunServerResult['httpServer'];
  let serverClosedPromise;

  const loadConfig = (server: NonNullable<InputConfigT['server']> = {}) =>
    Metro.loadConfig({config: require.resolve('../metro.config.js')}, {server});

  async function startServer(config: ConfigT, options: RunServerOptions = {}) {
    let onCloseResolve;
    serverClosedPromise = new Promise(resolve => (onCloseResolve = resolve));
    ({httpServer} = await Metro.runServer(config, {
      onClose: () => {
        onCloseResolve();
      },
      ...options,
    }));
  }

  // Reads the body: undici crashes if the server closes the socket while an
  // unread body is paused.
  const request = async (pathname: string) => {
    const response = await fetchAndClose(
      // $FlowFixMe[incompatible-use] - the server is listening on a TCP port
      'http://localhost:' + httpServer.address().port + pathname,
    );
    return {status: response.status, text: await response.text()};
  };

  afterEach(async () => {
    if (httpServer != null) {
      httpServer.close();
      await serverClosedPromise;
      httpServer = null;
    }
  });

  test('mounts config middleware inside framework middleware', async () => {
    const calls = [];
    const record =
      (name: string): Middleware =>
      (req, res, next) => {
        calls.push(name);
        next();
      };
    const config = await loadConfig({
      unstable_priorityMiddleware: [record('config priority')],
      unstable_middleware: [record('config middleware')],
    });
    await startServer(config, {
      unstable_priorityMiddleware: [record('framework priority')],
      unstable_middleware: [
        record('framework middleware'),
        (req, res) => {
          res.end('not found');
        },
      ],
    });

    expect((await request(BUNDLE_PATH)).status).toBe(200);
    expect(calls).toEqual(['framework priority', 'config priority']);

    calls.length = 0;
    expect((await request('/unhandled')).text).toBe('not found');
    expect(calls).toEqual([
      'framework priority',
      'config priority',
      'config middleware',
      'framework middleware',
    ]);
  });

  test('mounts deprecated unstable_extraMiddleware before unstable_priorityMiddleware', async () => {
    const calls = [];
    await startServer(await loadConfig(), {
      unstable_extraMiddleware: [
        (req, res, next) => {
          calls.push('extra');
          next();
        },
      ],
      unstable_priorityMiddleware: [
        (req, res, next) => {
          calls.push('framework priority');
          next();
        },
      ],
    });

    expect((await request(BUNDLE_PATH)).status).toBe(200);
    expect(calls).toEqual(['extra', 'framework priority']);
  });

  test('mounts entries with a path using connect semantics', async () => {
    const config = await loadConfig({
      unstable_priorityMiddleware: [
        [
          '/custom',
          (req, res) => {
            res.end(`${req.url} ${String(req.originalUrl)}`);
          },
        ],
      ],
    });
    await startServer(config);

    expect((await request('/custom/a')).text).toBe('/a /custom/a');
    expect((await request(BUNDLE_PATH)).status).toBe(200);
  });

  test('calls config, then runServer unstable_onServerCreated, before listening', async () => {
    const events: Array<string | [string, boolean]> = [];
    await startServer(
      await loadConfig({
        unstable_onServerCreated: metroServer => {
          events.push(['config', metroServer instanceof MetroServer]);
        },
      }),
      {
        unstable_onServerCreated: metroServer => {
          events.push(['runServer', metroServer instanceof MetroServer]);
        },
        onReady: () => {
          events.push('ready');
        },
      },
    );

    expect(events).toEqual([['config', true], ['runServer', true], 'ready']);
  });

  test('applies server.enhanceMiddleware without warning', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const enhanceMiddleware = jest.fn(middleware => middleware);
    await startServer(await loadConfig({enhanceMiddleware}));

    expect(enhanceMiddleware).toHaveBeenCalledWith(
      expect.any(Function),
      expect.any(MetroServer),
    );
    expect(warn).not.toHaveBeenCalled();
    expect((await request(BUNDLE_PATH)).status).toBe(200);
    warn.mockRestore();
  });
});
