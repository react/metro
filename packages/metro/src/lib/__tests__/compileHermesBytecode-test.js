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

import compileHermesBytecode from '../compileHermesBytecode';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';

jest.mock('node:child_process', () => ({execFile: jest.fn()}));
jest.mock('node:fs/promises', () => ({
  mkdtemp: jest.fn(),
  readFile: jest.fn(),
  rm: jest.fn(),
  writeFile: jest.fn(),
}));

const mockExecFile = execFile as $FlowFixMe;
const mockMkdtemp = mkdtemp as $FlowFixMe;
const mockReadFile = readFile as $FlowFixMe;
const mockRm = rm as $FlowFixMe;
const mockWriteFile = writeFile as $FlowFixMe;

const sourceMap = {
  version: 3,
  sources: ['bundle.js'],
  names: [],
  mappings: 'AAAA',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockMkdtemp.mockResolvedValue('/tmp/metro-hermes-bytecode-test');
  mockExecFile.mockImplementation((_path, _args, callback) =>
    callback(null, '', ''),
  );
  mockReadFile.mockImplementation((_filePath, encoding) =>
    encoding === 'utf8'
      ? Promise.resolve(JSON.stringify(sourceMap))
      : Promise.resolve(Buffer.from([0xc6, 0x1f, 0xbc, 0x03])),
  );
});

test('compiles a bundle and returns bytecode with its source map', async () => {
  await expect(
    compileHermesBytecode('/bin/hermesc', 'globalThis.answer = 42;'),
  ).resolves.toEqual({
    bytecode: Buffer.from([0xc6, 0x1f, 0xbc, 0x03]),
    sourceMap,
  });

  expect(mockWriteFile).toHaveBeenCalledWith(
    '/tmp/metro-hermes-bytecode-test/bundle.js',
    'globalThis.answer = 42;',
  );
  expect(mockExecFile).toHaveBeenCalledWith(
    '/bin/hermesc',
    [
      '-emit-binary',
      '-O0',
      '-g',
      '-w',
      '-output-source-map',
      '-out',
      '/tmp/metro-hermes-bytecode-test/bundle.hbc',
      '/tmp/metro-hermes-bytecode-test/bundle.js',
    ],
    expect.any(Function),
  );
  expect(mockRm).toHaveBeenCalledWith('/tmp/metro-hermes-bytecode-test', {
    force: true,
    recursive: true,
  });
});

test('removes temporary files when compilation fails', async () => {
  mockExecFile.mockImplementation((_path, _args, callback) =>
    callback(new Error('compiler failed')),
  );

  await expect(
    compileHermesBytecode('/bin/hermesc', 'invalid source'),
  ).rejects.toThrow('compiler failed');
  expect(mockRm).toHaveBeenCalledWith('/tmp/metro-hermes-bytecode-test', {
    force: true,
    recursive: true,
  });
});
