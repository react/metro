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

import type {Response} from '../../run/http';

import {canonicalize, compareOutputs} from '../canonicalBundle';

function response(status: number, body: string): Response {
  return {kind: 'response', status, headers: {}, body: Buffer.from(body)};
}

// A development bundle, whose modules carry their paths as verbose names.
function bundle(
  modules: ReadonlyArray<[number, string, string, ReadonlyArray<number>]>,
  entry: number,
): string {
  return [
    'var __BUNDLE_START_TIME__=Date.now();',
    ...modules.map(
      ([id, name, code, dependencies]) =>
        `__d(function (global, require, module, exports, _dependencyMap) {\n  ${code}\n}, ${id}, ${JSON.stringify(dependencies)}, ${JSON.stringify(name)});`,
    ),
    `__r(${entry});`,
    '//# sourceMappingURL=http://localhost:8081/index.map',
  ].join('\n');
}

describe('canonicalize', () => {
  test('names modules by path, so that ids and order do not matter', () => {
    const a = canonicalize(
      response(
        200,
        bundle(
          [
            [0, 'index.js', 'require(_dependencyMap[0]);', [1]],
            [1, 'a.js', 'module.exports = 1;', []],
          ],
          0,
        ),
      ),
      null,
      '',
    );
    const b = canonicalize(
      response(
        200,
        bundle(
          [
            [7, 'a.js', 'module.exports = 1;', []],
            [3, 'index.js', 'require(_dependencyMap[0]);', [7]],
          ],
          3,
        ),
      ),
      null,
      '',
    );
    expect(a.kind).toBe('bundle');
    expect(compareOutputs(a, b)).toBeNull();
  });

  test('describes a module with stale code', () => {
    const fresh = canonicalize(
      response(200, bundle([[0, 'index.js', 'module.exports = 2;', []]], 0)),
      null,
      '',
    );
    const stale = canonicalize(
      response(200, bundle([[0, 'index.js', 'module.exports = 1;', []]], 0)),
      null,
      '',
    );
    expect(compareOutputs(stale, fresh)).toMatch(/index\.js has stale code/);
  });

  test('compares failed builds by status, not by which error they report', () => {
    const transform = canonicalize(
      response(500, JSON.stringify({type: 'TransformError'})),
      null,
      '',
    );
    const resolution = canonicalize(
      response(500, JSON.stringify({type: 'UnableToResolveError'})),
      null,
      '',
    );
    const notFound = canonicalize(
      response(404, JSON.stringify({type: 'NotFoundError'})),
      null,
      '',
    );
    expect(compareOutputs(transform, resolution)).toBeNull();
    expect(compareOutputs(transform, notFound)).not.toBeNull();
  });

  test('a successful response that is not JavaScript is malformed', () => {
    expect(
      canonicalize(response(200, 'module.exports = {"a": ;'), null, ''),
    ).toEqual({
      kind: 'malformed',
      reason: expect.stringMatching(/not valid JavaScript/),
    });
  });
});
