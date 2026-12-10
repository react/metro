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

import type {CanonicalOutput} from '../canonicalBundle';

import {
  checkMultipart,
  checkNotModified,
  checkTerminalOutput,
  compareCli,
  findInconsistentCacheKey,
} from '../checks';

function bundleOf(
  modules: {[path: string]: string},
  scriptSources: ReadonlyArray<string> = [],
): CanonicalOutput {
  return {
    kind: 'bundle',
    bundle: {
      scripts: [],
      scriptSources,
      modules: Object.fromEntries(
        Object.entries(modules).map(([name, code]) => [
          name,
          {code, dependencies: [], map: null, source: '/project/' + name},
        ]),
      ),
    },
  };
}

describe('checkNotModified', () => {
  test('a 304 is wrong only if the bundle changed', () => {
    const before = bundleOf({'index.js': 'a'});
    const after = bundleOf({'index.js': 'b'});
    expect(checkNotModified(304, before, before)).toBeNull();
    expect(checkNotModified(200, before, after)).toBeNull();
    expect(checkNotModified(304, before, after)?.property).toBe(
      'not-modified-only-when-unchanged',
    );
  });
});

describe('checkMultipart', () => {
  test('the plain and multipart responses must match', () => {
    const plain = {status: 200, sha1: 'abc'};
    const observation = {
      bundle: bundleOf({}),
      plain,
      assets: null,
      symbolicated: null,
      lastModified: null,
    };
    expect(checkMultipart({...observation, multipart: plain})).toBeNull();
    expect(
      checkMultipart({...observation, multipart: {status: 200, sha1: 'def'}}),
    ).not.toBeNull();
  });
});

describe('compareCli', () => {
  test('`get-dependencies` lists the bundled files and asset variants', () => {
    const expected = bundleOf({'index.js': '', 'img.png': ''}, [
      '/project/polyfill.js',
    ]);
    const listed = [
      '/project/img.png',
      '/project/img@2x.png',
      '/project/index.js',
      '/project/polyfill.js',
    ];
    expect(
      compareCli(
        'get-dependencies',
        {kind: 'dependencies', files: listed},
        expected,
      ),
    ).toBeNull();
    expect(
      compareCli(
        'get-dependencies',
        {kind: 'dependencies', files: listed.slice(1)},
        expected,
      )?.kind,
    ).toBe('cli-get-dependencies:missing');
    expect(
      compareCli(
        'get-dependencies',
        {kind: 'dependencies', files: [...listed, '/project/other.js']},
        expected,
      )?.kind,
    ).toBe('cli-get-dependencies:extra');
  });

  test('a command that fails must fail for the server too', () => {
    const failed = {kind: 'failed', output: 'error'} as const;
    expect(
      compareCli('build', failed, {kind: 'error', status: 500, type: null}),
    ).toBeNull();
    expect(compareCli('build', failed, bundleOf({}))?.kind).toBe(
      'cli-build:outcome',
    );
  });
});

describe('findInconsistentCacheKey', () => {
  test('finds a key that stands for two values', () => {
    const entry = {
      key: 'k',
      value: 'v1',
      server: 'subject-0',
      event: 'set',
    } as const;
    expect(
      findInconsistentCacheKey([entry, {...entry, event: 'hit'}]),
    ).toBeNull();
    expect(
      findInconsistentCacheKey([
        entry,
        {...entry, value: 'v2', server: 'reference'},
      ]),
    ).toMatch(/has 2 different values/);
  });
});

describe('checkTerminalOutput', () => {
  test('plain, complete lines with every printable message are neat', () => {
    expect(
      checkTerminalOutput(' LOG  hello\n WARN  🚇 café\n', [
        'hello',
        '🚇 café',
      ]),
    ).toEqual([]);
    expect(checkTerminalOutput(' LOG  lone \ufffd\n', ['lone \ud800'])).toEqual(
      [],
    );
  });

  test('control characters, cut-off lines and missing messages are not', () => {
    expect(
      checkTerminalOutput(' LOG  \u001b[2Jclear\npartial', ['missing']).map(
        difference => difference.kind,
      ),
    ).toEqual(['control-characters', 'incomplete-line', 'missing-log']);
  });
});
