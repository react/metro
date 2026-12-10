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

import type {Report} from '../../report';
import type {RunResult} from '../../run/runScenario';
import type {Scenario} from '../../scenario/types';
import type {ShrinkOptions} from '../shrink';

import {decode} from '../../scenario/decode';
import fuzz from '../fuzz';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mockRunScenario = jest.fn<[Scenario], Promise<RunResult>>();
const mockWriteReport = jest.fn<[string, Report], void>();
const mockShrink = jest.fn<
  [Scenario, (candidate: Scenario) => Promise<boolean>, ShrinkOptions],
  Promise<Scenario>,
>();
jest.mock(
  '../../run/runScenario',
  () => (scenario: Scenario) => mockRunScenario(scenario),
);
jest.mock('../../report', () => ({
  writeReport: (directory: string, report: Report) =>
    mockWriteReport(directory, report),
}));
jest.mock(
  '../shrink',
  () =>
    (
      scenario: Scenario,
      isInteresting: (candidate: Scenario) => Promise<boolean>,
      options: ShrinkOptions,
    ) =>
      mockShrink(scenario, isInteresting, options),
);

const CLEAN: RunResult = {
  failures: [],
  features: new Set(['bundle matched']),
  stats: {
    settles: 1,
    comparisons: 1,
    bundlesCompared: 1,
    errorsCompared: 0,
    appsCompared: 0,
    transientDifferences: 0,
    durationMs: 0,
  },
  log: [],
  workspaceRoot: null,
};

let root: string;
let now: number;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'metro-fuzz-search-'));
  now = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  fs.rmSync(root, {recursive: true, force: true});
});

test('replays seeds before mutation without saving their features again', async () => {
  const seedDir = path.join(root, 'seeds');
  const outputDir = path.join(root, 'out');
  const seed = new Uint8Array(128);
  fs.mkdirSync(seedDir);
  fs.writeFileSync(path.join(seedDir, 'seed.bin'), Buffer.from(seed));

  mockRunScenario.mockImplementation(async () => {
    now++;
    return CLEAN;
  });

  const result = await fuzz({
    jobs: 2,
    durationMs: 3,
    corpusDirs: [seedDir],
    outputDir,
    inputLength: 128,
    knownSignatures: new Set(),
    shrinkRuns: 0,
  });

  expect(result.runs).toBe(3);
  expect(mockRunScenario).toHaveBeenNthCalledWith(1, decode(seed));
  expect(fs.readdirSync(path.join(outputDir, 'corpus'))).toEqual([]);
});

test('continues after runner, report and shrink failures', async () => {
  const failure = {
    property: 'test-property',
    signature: 'test-signature',
    message: 'test failure',
    step: 0,
  };
  mockRunScenario.mockImplementation(async () => {
    now++;
    if (now === 1) {
      return Promise.reject(null);
    }
    return now < 4 ? {...CLEAN, failures: [failure]} : CLEAN;
  });
  mockWriteReport.mockImplementationOnce(() => {
    throw new Error('report unavailable');
  });
  mockShrink.mockImplementationOnce(async () => {
    throw new Error('shrink unavailable');
  });
  const onEvent = jest.fn();

  const result = await fuzz({
    jobs: 1,
    durationMs: 4,
    corpusDirs: [],
    outputDir: root,
    inputLength: 128,
    knownSignatures: new Set(),
    shrinkRuns: 1,
    onEvent,
  });

  expect(result.runs).toBe(3);
  expect(result.failures).toEqual([{failure, directory: expect.any(String)}]);
  expect(mockWriteReport).toHaveBeenCalledTimes(2);
  for (const message of [
    'the runner itself failed: null',
    'report unavailable',
    'shrink unavailable',
  ]) {
    expect(onEvent).toHaveBeenCalledWith({
      type: 'log',
      message: expect.stringContaining(message),
    });
  }
});
