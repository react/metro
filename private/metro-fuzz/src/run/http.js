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

import http from 'node:http';

export type Response =
  | Readonly<{
      kind: 'response',
      status: number,
      headers: {[key: string]: string | Array<string> | void},
      body: Buffer,
    }>
  // The connection failed or broke before the response was complete.
  | Readonly<{kind: 'error', error: string}>
  | Readonly<{kind: 'timeout'}>
  // The client gave up on purpose.
  | Readonly<{kind: 'aborted'}>;

export type RequestOptions = Readonly<{
  port: number,
  path: string,
  method?: string,
  headers?: {[key: string]: string},
  body?: string,
  timeoutMs: number,
  abortAfterMs?: ?number,
}>;

export function request(options: RequestOptions): Promise<Response> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (response: Response) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        if (abort != null) {
          clearTimeout(abort);
        }
        resolve(response);
      }
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: {...options.headers},
        agent: false,
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () =>
          finish({
            kind: 'response',
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', error => finish({kind: 'error', error: error.message}));
        res.on('aborted', () =>
          finish({kind: 'error', error: 'aborted by server'}),
        );
      },
    );
    req.on('error', error => finish({kind: 'error', error: error.message}));
    const timeout = setTimeout(() => {
      finish({kind: 'timeout'});
      req.destroy();
    }, options.timeoutMs);
    const abort =
      options.abortAfterMs == null
        ? null
        : setTimeout(() => {
            finish({kind: 'aborted'});
            req.destroy();
          }, options.abortAfterMs);
    req.end(options.body);
  });
}
