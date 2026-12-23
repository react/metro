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

import type {ConfigT} from 'metro-config';
import type {
  HmrMessage,
  HmrUpdateMessage,
} from 'metro-runtime/src/modules/types';

const Metro = require('../../..');
const {mergeConfig} = require('metro-config');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const selfsigned = require('selfsigned');
const WebSocket = require('ws');

jest.useRealTimers();
jest.setTimeout(60 * 1000);

function checkHttpEndpoint(
  port: number,
  secure: boolean,
): Promise<{
  success: boolean,
  status: number,
  url: string,
}> {
  const protocol = secure ? 'https' : 'http';
  const url = `${protocol}://localhost:${port}/TestBundle.bundle?platform=ios&dev=true&minify=false`;

  return new Promise((resolve, reject) => {
    const onResponse = <SocketT>(res: http$IncomingMessage<SocketT>) => {
      // Consume the response body to properly close the connection
      res.on('data', () => {});
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve({success: true, status: res.statusCode, url});
        } else {
          reject(new Error(`Metro returned status ${res.statusCode}`));
        }
      });
    };
    const req = secure
      ? https.get(url, {rejectUnauthorized: false}, onResponse)
      : http.get(url, {}, onResponse);

    req.on('error', err => {
      reject(new Error(`Failed to connect to ${url}: ${err.message}`));
    });

    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error(`Request to ${url} timed out`));
    });
  });
}

function checkWebSocket(
  port: number,
  secure: boolean,
): Promise<{
  success: boolean,
  message: string,
  url: string,
}> {
  const protocol = secure ? 'wss' : 'ws';
  const url = `${protocol}://localhost:${port}/hot`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      rejectUnauthorized: false,
    });

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket connection to ${url} timed out`));
    }, 5000);

    ws.on('open', () => {
      clearTimeout(timeout);
      ws.close();
      resolve({
        success: true,
        message: 'WebSocket connection established',
        url,
      });
    });

    ws.on('error', err => {
      clearTimeout(timeout);
      reject(
        new Error(`WebSocket connection to ${url} failed: ${err.message}`),
      );
    });
  });
}

test('uses the served bundle module ID in an HMR update', async () => {
  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'metro-hmr-')),
  );
  try {
    const projectRoot = path.join(tmpDir, 'project');
    fs.mkdirSync(projectRoot);
    const entryFile = path.join(projectRoot, 'index.js');
    fs.writeFileSync(entryFile, 'module.exports = 1;');
    const baseConfig = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });
    const createModuleIdFactory = jest.fn(
      baseConfig.serializer.createModuleIdFactory,
    );
    const config = mergeConfig(baseConfig, {
      projectRoot,
      watchFolders: [projectRoot, ...baseConfig.watchFolders],
      fileMapCacheDirectory: tmpDir,
      serializer: {
        createModuleIdFactory,
        getPolyfills: (): ReadonlyArray<string> => [],
      },
    });
    const {promise: closed, resolve: onClose} = Promise.withResolvers<void>();
    const {httpServer} = await Metro.runServer(config, {
      host: '127.0.0.1',
      watch: true,
      onClose,
    });
    try {
      const address = httpServer.address();
      if (address == null || typeof address === 'string') {
        throw new Error('Expected Metro to listen on a TCP port');
      }
      const host = `127.0.0.1:${address.port}`;
      const bundleUrl = `http://${host}/index.bundle?platform=ios&dev=true&minify=false`;
      const response = await fetch(bundleUrl, {headers: {Connection: 'close'}});
      const bundle = await response.text();
      if (!response.ok) {
        throw new Error(`Metro returned ${response.status}: ${bundle}`);
      }
      const entryId = /__r\((\d+)\);/.exec(bundle)?.[1];
      expect(entryId).toBeDefined();

      const socket = new WebSocket(`ws://${host}/hot`);
      const timeout = setTimeout(() => socket.terminate(), 15_000);
      try {
        const update = await new Promise<HmrUpdateMessage>(
          (resolve, reject) => {
            socket.on('error', reject);
            socket.on('close', () =>
              reject(new Error('WebSocket closed before the HMR update')),
            );
            socket.on('open', () =>
              socket.send(
                JSON.stringify({
                  type: 'register-entrypoints',
                  entryPoints: [bundleUrl],
                }),
              ),
            );
            socket.on('message', data => {
              const message: HmrMessage = JSON.parse(String(data));
              if (message.type === 'error') {
                reject(new Error(JSON.stringify(message.body)));
              } else if (message.type === 'bundle-registered') {
                fs.writeFileSync(entryFile, 'module.exports = 2;');
              } else if (
                message.type === 'update' &&
                !message.body.isInitialUpdate
              ) {
                resolve(message);
              }
            });
          },
        );
        expect(update.body.modified.map(({module: [id]}) => id)).toEqual([
          Number(entryId),
        ]);
        expect(createModuleIdFactory).toHaveBeenCalledTimes(1);
      } finally {
        clearTimeout(timeout);
        socket.terminate();
      }
    } finally {
      httpServer.close();
      await closed;
    }
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

describe('Metro development server endpoints', () => {
  let httpServer;
  let serverClosedPromise;
  let port;

  afterEach(async () => {
    if (httpServer) {
      httpServer.close();
      await serverClosedPromise;
      httpServer = null;
    }
  });

  describe('HTTP server (no TLS)', () => {
    beforeEach(async () => {
      const config = await Metro.loadConfig({
        config: require.resolve('../metro.config.js'),
      });

      let onCloseResolve;
      serverClosedPromise = new Promise(resolve => (onCloseResolve = resolve));

      ({httpServer} = await Metro.runServer(config, {
        onClose: () => {
          onCloseResolve();
        },
      }));

      port = httpServer.address().port;
    });

    test('HTTP endpoint is reachable', async () => {
      const result = await checkHttpEndpoint(port, false);
      expect(result.success).toBe(true);
      expect(result.status).toBe(200);
    });

    test('WS /hot endpoint is reachable', async () => {
      const result = await checkWebSocket(port, false);
      expect(result.success).toBe(true);
    });

    test('HTTPS endpoint is not reachable on HTTP server', async () => {
      await expect(checkHttpEndpoint(port, true)).rejects.toThrow();
    });

    test('WSS /hot endpoint is not reachable on HTTP server', async () => {
      await expect(checkWebSocket(port, true)).rejects.toThrow();
    });
  });

  describe('HTTPS server (with TLS)', () => {
    beforeEach(async () => {
      const baseConfig = await Metro.loadConfig({
        config: require.resolve('../metro.config.js'),
      });

      const selfSignedPems = await selfsigned.generate(
        [{name: 'commonName', value: 'localhost'}],
        {days: 1},
      );
      const config: ConfigT = {
        ...baseConfig,
        server: {
          ...baseConfig.server,
          tls: {
            key: selfSignedPems.private,
            cert: selfSignedPems.cert,
          },
        },
      };

      let onCloseResolve;
      serverClosedPromise = new Promise(resolve => (onCloseResolve = resolve));

      ({httpServer} = await Metro.runServer(config, {
        onClose: () => {
          onCloseResolve();
        },
      }));

      port = httpServer.address().port;
    });

    test('HTTPS endpoint is reachable', async () => {
      const result = await checkHttpEndpoint(port, true);
      expect(result.success).toBe(true);
      expect(result.status).toBe(200);
    });

    test('WSS /hot endpoint is reachable', async () => {
      const result = await checkWebSocket(port, true);
      expect(result.success).toBe(true);
    });

    test('HTTP endpoint is not reachable on HTTPS server', async () => {
      await expect(checkHttpEndpoint(port, false)).rejects.toThrow();
    });

    test('WS /hot endpoint is not reachable on HTTPS server', async () => {
      await expect(checkWebSocket(port, false)).rejects.toThrow();
    });
  });
});
