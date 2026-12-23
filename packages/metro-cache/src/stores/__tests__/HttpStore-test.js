/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

const {PassThrough} = require('node:stream');
const zlib = require('node:zlib');

describe('HttpStore', () => {
  let HttpStore;
  let httpPassThrough;

  function responseHttpOk(data, statusCode = 200) {
    const res = Object.assign(new PassThrough(), {
      statusCode,
    });

    process.nextTick(() => {
      res.write(zlib.gzipSync(data));
      res.end();
    });

    return res;
  }

  function responseHttpError(statusCode) {
    const res = Object.assign(new PassThrough(), {
      statusCode,
    });

    process.nextTick(() => {
      res.write('HTTP error body');
      res.end();
    });

    return res;
  }

  function responseError(err) {
    const res = Object.assign(new PassThrough(), {
      statusCode: 200,
    });

    process.nextTick(() => {
      res.emit('error', err);
    });

    return res;
  }

  beforeEach(() => {
    jest
      .resetModules()
      .resetAllMocks()
      .useFakeTimers({legacyFakeTimers: true}) // Legacy fake timers are reset by `resetAllMocks()`
      .mock('node:http')
      .mock('node:https');

    httpPassThrough = new PassThrough();
    jest.requireMock('node:http').request.mockReturnValue(httpPassThrough);
    jest.requireMock('node:https').request.mockReturnValue(httpPassThrough);

    HttpStore = require('../HttpStore').default;
  });

  test('works with HTTP and HTTPS', () => {
    const httpStore = new HttpStore({endpoint: 'http://example.com'});
    const httpsStore = new HttpStore({endpoint: 'https://example.com'});

    httpStore.get(Buffer.from('foo'));
    expect(jest.requireMock('node:http').request).toHaveBeenCalledTimes(1);
    expect(jest.requireMock('node:https').request).not.toHaveBeenCalled();

    jest.clearAllMocks();

    httpsStore.get(Buffer.from('foo'));
    expect(jest.requireMock('node:http').request).not.toHaveBeenCalled();
    expect(jest.requireMock('node:https').request).toHaveBeenCalledTimes(1);
  });

  test('gets using the network via GET method', async () => {
    const store = new HttpStore({endpoint: 'http://www.example.com/endpoint'});
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');
    expect(opts.host).toEqual('www.example.com');
    expect(opts.path).toEqual('/endpoint/6b6579');
    expect(opts.timeout).toEqual(5000);

    callback(responseHttpOk(JSON.stringify({foo: 42})));
    jest.runAllTimers();

    expect(await promise).toEqual({foo: 42});
  });

  test.each([
    ['http://www.example.com', '/6b6579'],
    ['http://www.example.com/', '/6b6579'],
    ['http://www.example.com/endpoint/', '/endpoint/6b6579'],
  ])('puts one slash between endpoint %s and the key', (endpoint, path) => {
    const store = new HttpStore({endpoint});
    store.get(Buffer.from('key'));
    store.set(Buffer.from('key'), {foo: 42});
    const {request} = jest.requireMock('node:http');

    expect(request.mock.calls.map(([opts]) => opts.path)).toEqual([path, path]);
  });

  test('limits the agent to maxSockets, defaulting to 64', () => {
    const {Agent} = jest.requireMock('node:http');
    expect(new HttpStore({endpoint: 'http://example.com'})).toBeInstanceOf(
      HttpStore,
    );
    expect(
      new HttpStore({endpoint: 'http://example.com', maxSockets: 256}),
    ).toBeInstanceOf(HttpStore);

    expect(Agent.mock.calls[0][0]).toMatchObject({
      maxSockets: 64,
      maxFreeSockets: 64,
    });
    expect(Agent.mock.calls[2][0]).toMatchObject({
      maxSockets: 256,
      maxFreeSockets: 256,
    });
  });

  test('adds the params from getParams to every request', async () => {
    const getParams = jest.fn(() =>
      Promise.resolve(new URLSearchParams({token: 'abc'})),
    );
    const store = new HttpStore({
      endpoint: 'http://www.example.com/endpoint',
      params: new URLSearchParams({bucket: 'b'}),
      getParams,
    });
    const promise = store.get(Buffer.from('key'));
    // The request starts once the params have resolved.
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(getParams).toHaveBeenCalledTimes(1);
    expect(opts.path).toEqual('/endpoint/6b6579?bucket=b&token=abc');

    callback(responseHttpOk(JSON.stringify({foo: 42})));
    jest.runAllTimers();

    expect(await promise).toEqual({foo: 42});
  });

  test('rejects with a NetworkError when getParams rejects', async () => {
    const store = new HttpStore({
      endpoint: 'http://example.com',
      getParams: () => Promise.reject(new Error('mint failed')),
    });

    const error = await store.get(Buffer.from('key')).catch(e => e);

    expect(error).toBeInstanceOf(HttpStore.NetworkError);
    expect(error.message).toMatch(/mint failed/);
    expect(jest.requireMock('node:http').request).not.toHaveBeenCalled();
  });

  test('rejects with a NetworkError when getParams throws', async () => {
    const store = new HttpStore({
      endpoint: 'http://example.com',
      getParams: () => {
        throw new Error('token file missing');
      },
    });

    const error = await store.get(Buffer.from('key')).catch(e => e);

    expect(error).toBeInstanceOf(HttpStore.NetworkError);
    expect(error.message).toMatch(/token file missing/);
    expect(jest.requireMock('node:http').request).not.toHaveBeenCalled();
  });

  test('rejects when an HTTP different from 200 is returned', done => {
    const store = new HttpStore({endpoint: 'http://example.com'});
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');

    callback(responseHttpError(503));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.HttpError);
      expect(err.message).toMatch(/HTTP error: 503 Service Unavailable/);
      expect(err.code).toBe(503);
      done();
    });
  });

  test('does not retry when maxAttempts==1', async () => {
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 1,
      retryStatuses: [429],
    });
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');

    callback(responseHttpError(429));
    jest.runAllTimers();

    let err = null;
    try {
      await promise;
    } catch (e) {
      err = e;
    }

    expect(err).toBeInstanceOf(HttpStore.HttpError);
    expect(err.message).toMatch(/HTTP error: 429 Too Many Requests/);
    expect(err.code).toBe(429);
    expect(jest.requireMock('node:http').request).toHaveBeenCalledTimes(1);
  });

  test('retries http errors when maxAttempts>1 and status in retryStatuses', async () => {
    jest.useRealTimers();
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 2,
      retryStatuses: [429],
    });
    const {request} = jest.requireMock('node:http');

    request.mockImplementation((opts, callback) => {
      if (request.mock.calls.length === 1) {
        callback(responseHttpError(429));
      } else {
        callback(responseHttpOk(JSON.stringify({foo: 42}), 200));
      }
      return httpPassThrough;
    });

    expect(await store.get(Buffer.from('key'))).toEqual({foo: 42});
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('throws when retries exceed maxAttempts', async () => {
    jest.useRealTimers();
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 3,
      retryStatuses: [429],
    });
    const {request} = jest.requireMock('node:http');

    request.mockImplementation((opts, callback) => {
      callback(responseHttpError(429));
      return httpPassThrough;
    });

    let err;
    try {
      await store.get(Buffer.from('key'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpStore.HttpError);
    expect(err.message).toMatch(/HTTP error: 429 Too Many Requests/);
    expect(err.code).toBe(429);
    expect(request).toHaveBeenCalledTimes(3);
  });

  test('retries timeouts when maxAttempts>1 and retryNetworkErrors=true', async () => {
    jest.useRealTimers();
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 2,
      retryNetworkErrors: true,
    });
    const {request} = jest.requireMock('node:http');

    request.mockImplementation((opts, callback) => {
      if (request.mock.calls.length === 1) {
        process.nextTick(() => {
          httpPassThrough.emit('timeout');
        });
      } else {
        callback(responseHttpOk(JSON.stringify({foo: 42}), 200));
      }
      return httpPassThrough;
    });

    expect(await store.get(Buffer.from('key'))).toEqual({foo: 42});
    expect(request).toHaveBeenCalledTimes(2);
  });

  test.each(['get', 'set'])(
    '%s() retries a connection lost mid-response when retryNetworkErrors is set',
    async method => {
      jest.useRealTimers();
      const store = new HttpStore({
        endpoint: 'http://example.com',
        maxAttempts: 2,
        retryNetworkErrors: true,
      });
      const {request} = jest.requireMock('node:http');

      request.mockImplementation((opts, callback) => {
        const err = new Error('aborted');
        err.code = 'ECONNRESET';
        callback(
          request.mock.calls.length === 1
            ? responseError(err)
            : responseHttpOk('{"foo":42}'),
        );
        return new PassThrough().resume();
      });

      await store[method](Buffer.from('key'), {foo: 42});

      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  test('get() includes HTTP error body in rejection with debug: true', done => {
    const store = new HttpStore({endpoint: 'http://example.com', debug: true});
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');

    callback(responseHttpError(503));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.HttpError);
      expect(err.message).toMatch(
        /HTTP error: 503 Service Unavailable.*HTTP error body/s,
      );
      expect(err.code).toBe(503);
      done();
    });
  });

  test('get() resolves when the HTTP code is in additionalSuccessStatuses', async () => {
    const store = new HttpStore({
      endpoint: 'http://www.example.com/endpoint',
      additionalSuccessStatuses: [419],
    });
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');
    expect(opts.host).toEqual('www.example.com');
    expect(opts.path).toEqual('/endpoint/6b6579');
    expect(opts.timeout).toEqual(5000);

    callback(responseHttpOk(JSON.stringify({foo: 42}), 419));
    jest.runAllTimers();

    expect(await promise).toEqual({foo: 42});
  });

  test('rejects when it gets an invalid JSON response', done => {
    const store = new HttpStore({endpoint: 'http://example.com'});
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');

    callback(responseHttpOk('{"foo": 4')); // Intentionally unterminated JSON.
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(SyntaxError);
      done();
    });
  });

  test('rejects when the HTTP layer throws', done => {
    const store = new HttpStore({endpoint: 'http://example.com'});
    const promise = store.get(Buffer.from('key'));
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('GET');

    callback(responseError(new Error('ENOTFOUND')));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.NetworkError);
      expect(err.message).toBe('ENOTFOUND');
      done();
    });
  });

  test('set() retries use the set endpoint config, not the get endpoint', async () => {
    jest.useRealTimers();
    // Distinct read/write retry config: reads do not retry, writes retry 503s.
    const store = new HttpStore({
      getOptions: {endpoint: 'http://example.com', maxAttempts: 1},
      setOptions: {
        endpoint: 'http://example.com',
        maxAttempts: 2,
        retryStatuses: [503],
      },
    });
    const {request} = jest.requireMock('node:http');

    request.mockImplementation((opts, callback) => {
      if (request.mock.calls.length === 1) {
        callback(responseHttpError(503));
      } else {
        callback(responseHttpOk(''));
      }
      return new PassThrough();
    });

    let error;
    try {
      await store.set(Buffer.from('key-set'), {foo: 42});
    } catch (e) {
      error = e;
    }

    expect(error).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });

  test('sets using the network via PUT method', done => {
    const store = new HttpStore({endpoint: 'http://www.example.com/endpoint'});
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];
    const buf = [];

    expect(opts.method).toEqual('PUT');
    expect(opts.host).toEqual('www.example.com');
    expect(opts.path).toEqual('/endpoint/6b65792d736574');
    expect(opts.timeout).toEqual(5000);

    callback(responseHttpOk(''));

    httpPassThrough.on('data', chunk => {
      buf.push(chunk);
    });

    httpPassThrough.on('end', async () => {
      expect(zlib.gunzipSync(Buffer.concat(buf)).toString()).toBe('{"foo":42}');
      await promise; // Ensure that the setting promise successfully finishes.

      done();
    });
  });

  test('rejects when setting and HTTP fails', done => {
    const store = new HttpStore({endpoint: 'http://example.com'});
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('PUT');

    callback(responseError(new Error('ENOTFOUND')));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.NetworkError);
      expect(err.message).toBe('ENOTFOUND');
      done();
    });
  });

  test('rejects with a NetworkError when the set request socket errors', async () => {
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 1,
    });
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts] = jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('PUT');

    const err = new Error('read ECONNRESET');
    err.code = 'ECONNRESET';
    httpPassThrough.emit('error', err);

    await expect(promise).rejects.toMatchObject({
      constructor: HttpStore.NetworkError,
      code: 'ECONNRESET',
      message: 'read ECONNRESET',
    });
  });

  test('set() retries a request socket error when retryNetworkErrors is set', async () => {
    jest.useRealTimers();
    const store = new HttpStore({
      endpoint: 'http://example.com',
      maxAttempts: 2,
      retryNetworkErrors: true,
    });
    const {request} = jest.requireMock('node:http');

    request.mockImplementation((opts, callback) => {
      const req = new PassThrough();

      if (request.mock.calls.length === 1) {
        const err = new Error('read ECONNRESET');
        err.code = 'ECONNRESET';
        process.nextTick(() => req.emit('error', err));
      } else {
        callback(responseHttpOk(''));
        req.resume();
      }

      return req;
    });

    await store.set(Buffer.from('key-set'), {foo: 42});

    expect(request).toHaveBeenCalledTimes(2);
  });

  test('set() resolves when the HTTP code is in additionalSuccessStatuses', done => {
    const store = new HttpStore({
      endpoint: 'http://www.example.com/endpoint',
      additionalSuccessStatuses: [403],
    });
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('PUT');
    expect(opts.host).toEqual('www.example.com');
    expect(opts.path).toEqual('/endpoint/6b65792d736574');
    expect(opts.timeout).toEqual(5000);

    callback(responseHttpError(403));

    httpPassThrough.on('data', () => {});

    httpPassThrough.on('end', async () => {
      await promise; // Ensure that the setting promise successfully finishes.

      done();
    });
  });

  test('rejects when setting and HTTP returns an error response', done => {
    const store = new HttpStore({endpoint: 'http://example.com'});
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('PUT');

    callback(responseHttpError(403));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.HttpError);
      expect(err.message).toMatch(/HTTP error: 403 Forbidden/);
      expect(err.code).toBe(403);
      done();
    });
  });

  test('set() includes HTTP error body in rejection with debug: true', done => {
    const store = new HttpStore({endpoint: 'http://example.com', debug: true});
    const promise = store.set(Buffer.from('key-set'), {foo: 42});
    const [opts, callback] =
      jest.requireMock('node:http').request.mock.calls[0];

    expect(opts.method).toEqual('PUT');

    callback(responseHttpError(403));
    jest.runAllTimers();

    promise.catch(err => {
      expect(err).toBeInstanceOf(HttpStore.HttpError);
      expect(err.message).toMatch(
        /HTTP error: 403 Forbidden.*HTTP error body/s,
      );
      expect(err.code).toBe(403);
      done();
    });
  });

  test('gets the same value that was set', async () => {
    const store = new HttpStore({endpoint: 'http://www.example.com/endpoint'});
    const chunks = [];
    let storedValue;

    httpPassThrough.on('data', chunk => {
      chunks.push(chunk);
    });

    httpPassThrough.on('end', () => {
      storedValue = zlib.gunzipSync(Buffer.concat(chunks));

      const callbackSet =
        jest.requireMock('node:http').request.mock.calls[0][1];

      callbackSet(responseHttpOk(''));
    });

    await store.set(Buffer.from('key-set'), {foo: 42});

    const promiseGet = store.get(Buffer.from('key-set'));
    const callbackGet = jest.requireMock('node:http').request.mock.calls[1][1];

    callbackGet(responseHttpOk(storedValue));

    expect(await promiseGet).toEqual({foo: 42});
  });

  test('gets the same value that was set when storing buffers', async () => {
    const store = new HttpStore({endpoint: 'http://www.example.com/endpoint'});
    const chunks = [];
    let storedValue;

    httpPassThrough.on('data', chunk => {
      chunks.push(chunk);
    });

    httpPassThrough.on('end', () => {
      storedValue = zlib.gunzipSync(Buffer.concat(chunks));

      const callbackSet =
        jest.requireMock('node:http').request.mock.calls[0][1];

      callbackSet(responseHttpOk(''));
    });

    const bufferValue = Buffer.from([0xfb, 0xca, 0xc4]);

    await store.set(Buffer.from('key-set'), bufferValue);

    const promiseGet = store.get(Buffer.from('key-set'));
    const callbackGet = jest.requireMock('node:http').request.mock.calls[1][1];

    callbackGet(responseHttpOk(storedValue));

    expect(await promiseGet).toEqual(bufferValue);
  });
});
