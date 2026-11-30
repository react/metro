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

import type {MixedSourceMap} from 'metro-source-map';

import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

export default async function compileHermesBytecode(
  hermesCompilerPath: string,
  bundle: string,
): Promise<{bytecode: Buffer, sourceMap: MixedSourceMap}> {
  const workingDirectory = await mkdtemp(
    path.join(os.tmpdir(), 'metro-hermes-bytecode-'),
  );
  const sourcePath = path.join(workingDirectory, 'bundle.js');
  const bytecodePath = path.join(workingDirectory, 'bundle.hbc');

  try {
    await writeFile(sourcePath, bundle);
    await execFileAsync(hermesCompilerPath, [
      '-emit-binary',
      '-O0',
      '-g',
      '-w',
      '-output-source-map',
      '-out',
      bytecodePath,
      sourcePath,
    ]);

    return {
      bytecode: await readFile(bytecodePath),
      sourceMap: JSON.parse(await readFile(`${bytecodePath}.map`, 'utf8')),
    };
  } finally {
    await rm(workingDirectory, {force: true, recursive: true});
  }
}
