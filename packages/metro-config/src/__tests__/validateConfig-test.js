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

import getDefaultConfig from '../defaults';
import {validateConfig} from '../validateConfig';
import {stripVTControlCharacters} from 'node:util';

function validate(config: unknown): {
  error: ?Error,
  warnings: Array<string>,
} {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  let error = null;
  try {
    validateConfig(config);
  } catch (e) {
    error = e;
  }
  const warnings = warn.mock.calls.map(([message]) =>
    stripVTControlCharacters(message),
  );
  warn.mockRestore();
  return {error, warnings};
}

describe('validateConfig', () => {
  test.each([
    ['the default config', getDefaultConfig.getDefaultValues()],
    ['server.tls as an object', {server: {tls: {cert: 'cert', key: 'key'}}}],
    ['a null resolver.useWatchman', {resolver: {useWatchman: null}}],
    ['an array resolver.blockList', {resolver: {blockList: [/a/, /b/]}}],
    [
      'server middleware with a path',
      {server: {unstable_middleware: [['/path', () => {}]]}},
    ],
    ['an undefined option', {cacheVersion: undefined}],
    ['an unknown transformer option', {transformer: {customOption: true}}],
    ['a top-level "//" comment', {'//': 'comment'}],
  ])('accepts %s', (_, config) => {
    expect(validate(config)).toEqual({error: null, warnings: []});
  });

  // Each of these was also rejected by `jest-validate`.
  test.each([
    [
      'a mistyped option two levels deep',
      {watcher: {healthCheck: {interval: '5'}}},
    ],
    [
      'a mistyped option whose default is null',
      {server: {unstable_serverRoot: 1}},
    ],
    ['a maxWorkers that is neither a number nor a string', {maxWorkers: true}],
    ['an undefined maxWorkers', {maxWorkers: undefined}],
    ['a server.tls object with a mistyped option', {server: {tls: {cert: 1}}}],
  ])('throws for %s', (_, config) => {
    const {error, warnings} = validate(config);
    expect(error).toBeInstanceOf(Error);
    expect(warnings).toEqual([]);
  });

  test.each([
    ['an option in resolver', {resolver: {useWatchman: 'yes'}}],
    ['a reporter without update()', {reporter: {}}],
    ['an array element', {watchFolders: [1]}],
    ['a null value', {cacheVersion: null}],
    ['a string maxWorkers', {maxWorkers: '50%'}],
  ])('only warns for %s', (_, config) => {
    const {error, warnings} = validate(config);
    expect(error).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  test('formats errors without a stack trace', () => {
    const {error} = validate({projectRoot: 1, server: {port: '8081'}});
    expect(error?.stack).toBe(error?.message);
    expect(stripVTControlCharacters(error?.message ?? '')).toMatchSnapshot();
  });

  test.each([
    ['a mistyped option', {resolver: {blockList: ['/x/']}}],
    ['an unknown option', {foo: 1}],
    ['a misspelled option', {server: {prt: 8081}}],
    [
      'a misspelled option in a union',
      {server: {tls: {cert: 'cert', kye: 'key'}}},
    ],
  ])('formats a warning for %s', (_, config) => {
    expect(validate(config).warnings).toMatchSnapshot();
  });
});
