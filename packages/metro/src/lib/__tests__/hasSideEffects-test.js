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

'use strict';

import typeof MockPath from 'node:path';

import hasSideEffects, {buildHasSideEffectsFn} from '../hasSideEffects';
import fs from 'node:fs';

jest.mock('node:fs', () => new (require('metro-memory-fs'))());
jest.mock('node:path', () => jest.requireActual<MockPath>('node:path').posix);

describe('buildHasSideEffectsFn', () => {
  beforeAll(() => {
    fs.mkdirSync('/app');
    fs.writeFileSync('/app/package.json', '{"sideEffects":false}');
    fs.mkdirSync('/app/node_modules');
    fs.mkdirSync('/app/node_modules/no-manifest');
    fs.mkdirSync('/app/pkg');
    fs.writeFileSync(
      '/app/pkg/package.json',
      '{"sideEffects":["./src/init.js"]}',
    );
    fs.mkdirSync('/app/pkg/src');
    fs.mkdirSync('/app/pkg/nested');
    fs.writeFileSync('/app/pkg/nested/package.json', '{}');
    fs.symlinkSync('/app/pkg', '/app/node_modules/linked');
  });

  test('uses the nearest package, even when it has no declaration', () => {
    const check = buildHasSideEffectsFn();
    expect(check('/app/index.js')).toBe(false);
    expect(check('/app/pkg/src/init.js')).toBe(true);
    expect(check('/app/pkg/src/unused.js')).toBe(false);
    expect(check('/app/pkg/nested/index.js')).toBe(true);
  });

  test('does not inherit sideEffects across node_modules', () => {
    const check = buildHasSideEffectsFn();
    expect(check('/app/node_modules/no-manifest/index.js')).toBe(true);
  });

  test('matches relative to a linked package root', () => {
    const check = buildHasSideEffectsFn();
    expect(check('/app/node_modules/linked/src/init.js')).toBe(true);
    expect(check('/app/node_modules/linked/src/unused.js')).toBe(false);
  });
});

describe('hasSideEffects', () => {
  const packageRoot = '/repo/pkg';

  test('matches slashless patterns at any depth, but anchors ./ at the package root', () => {
    const file = '/repo/pkg/src/deep/init.js';
    expect(hasSideEffects(file, ['*.css', 'init.js'], packageRoot)).toBe(true);
    expect(hasSideEffects(file, ['*.js'], packageRoot)).toBe(true);
    expect(hasSideEffects(file, ['./*.js'], packageRoot)).toBe(false);
    expect(hasSideEffects(file, ['deep/*.js'], packageRoot)).toBe(false);
    expect(hasSideEffects(file, [], packageRoot)).toBe(false);
  });

  test('matches globs through hidden directories', () => {
    expect(
      hasSideEffects('/repo/pkg/.dist/init.js', ['**/*.js'], packageRoot),
    ).toBe(true);
  });

  test('treats malformed declarations conservatively', () => {
    const file = '/repo/pkg/src/module.js';
    expect(hasSideEffects(file, [''], packageRoot)).toBe(true);
    expect(hasSideEffects(file, ['*.css', null], packageRoot)).toBe(true);
    expect(hasSideEffects(file, 'false', packageRoot)).toBe(true);
  });

  test('returns true for undefined sideEffects (conservative default)', () => {
    expect(
      hasSideEffects('/repo/pkg/src/index.js', undefined, packageRoot),
    ).toBe(true);
  });

  test('returns true for sideEffects=true', () => {
    expect(hasSideEffects('/repo/pkg/src/index.js', true, packageRoot)).toBe(
      true,
    );
  });

  test('returns false for sideEffects=false', () => {
    expect(hasSideEffects('/repo/pkg/src/index.js', false, packageRoot)).toBe(
      false,
    );
  });

  test('matches glob arrays (e.g. *.css)', () => {
    expect(
      hasSideEffects('/repo/pkg/src/styles.css', ['**/*.css'], packageRoot),
    ).toBe(true);
    expect(
      hasSideEffects('/repo/pkg/src/utils.js', ['**/*.css'], packageRoot),
    ).toBe(false);
  });

  test('matches patterns with and without ./ prefix', () => {
    expect(
      hasSideEffects(
        '/repo/pkg/src/polyfill.js',
        ['./src/polyfill.js'],
        packageRoot,
      ),
    ).toBe(true);
    expect(
      hasSideEffects(
        '/repo/pkg/src/polyfill.js',
        ['src/polyfill.js'],
        packageRoot,
      ),
    ).toBe(true);
  });
});
