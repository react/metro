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

import type {Failure, RunResult} from '../run/runScenario';
import type {Scenario} from '../scenario/types';

import {writeReport} from '../report';
import runScenario from '../run/runScenario';
import {decode} from '../scenario/decode';
import mutate, {randomInt} from './mutate';
import shrink from './shrink';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type CampaignOptions = Readonly<{
  // Scenarios run at once. Each runs its own Metro processes.
  jobs: number,
  durationMs: number,
  // Directories of inputs to start from, e.g. an earlier campaign's corpus.
  corpusDirs: ReadonlyArray<string>,
  // Receives `corpus/` (inputs that did something new) and `failures/` (one
  // directory per distinct failure).
  outputDir: string,
  inputLength: number,
  // Signatures of failures already known, which are not reported again.
  knownSignatures: ReadonlySet<string>,
  shrinkRuns: number,
  onEvent?: (event: CampaignEvent) => void,
}>;

export type CampaignEvent =
  | Readonly<{
      type: 'progress',
      runs: number,
      features: number,
      corpus: number,
      failures: number,
      bundlesCompared: number,
      errorsCompared: number,
    }>
  | Readonly<{type: 'failure', failure: Failure, directory: string}>
  | Readonly<{type: 'log', message: string}>;

export type CampaignResult = Readonly<{
  runs: number,
  failures: ReadonlyArray<{failure: Failure, directory: string}>,
}>;

/**
 * Runs scenarios until time runs out: random inputs, and mutations of inputs
 * that made Metro do something no earlier input did. Each new kind of
 * failure is shrunk and written out as a report.
 */
export default async function fuzz(
  options: CampaignOptions,
): Promise<CampaignResult> {
  const deadline = Date.now() + options.durationMs;
  const corpusDir = path.join(options.outputDir, 'corpus');
  const failuresDir = path.join(options.outputDir, 'failures');
  fs.mkdirSync(corpusDir, {recursive: true});
  fs.mkdirSync(failuresDir, {recursive: true});

  const corpus: Array<Uint8Array> = [];
  for (const dir of options.corpusDirs) {
    for (const file of safeReaddir(dir)) {
      corpus.push(new Uint8Array(fs.readFileSync(path.join(dir, file))));
    }
  }
  const features = new Set<string>();
  const seen = new Set(options.knownSignatures);
  const found: Array<{failure: Failure, directory: string}> = [];
  let runs = 0;
  let bundlesCompared = 0;
  let errorsCompared = 0;

  const emit = (event: CampaignEvent) => options.onEvent?.(event);
  const progress = () =>
    emit({
      type: 'progress',
      runs,
      features: features.size,
      corpus: corpus.length,
      failures: found.length,
      bundlesCompared,
      errorsCompared,
    });

  const logError = (message: string, error: unknown) => {
    const detail =
      error instanceof Error ? (error.stack ?? error.message) : error;
    emit({type: 'log', message: `${message}: ${String(detail)}`});
  };

  const addFeatures = (result: RunResult): boolean => {
    const previousSize = features.size;
    for (const feature of result.features) {
      features.add(feature);
    }
    return features.size !== previousSize;
  };

  const report = async (
    input: Uint8Array,
    scenario: Scenario,
    failure: Failure,
    result: RunResult,
  ) => {
    const directory = path.join(
      failuresDir,
      hash(Buffer.from(failure.signature)).slice(0, 16),
    );
    // Written first, so that a campaign that ends while shrinking keeps it.
    try {
      writeReport(directory, {
        input,
        scenario,
        failure,
        result,
        minimized: null,
      });
    } catch (error: unknown) {
      logError(`could not write the report for ${failure.signature}`, error);
      return;
    }
    seen.add(failure.signature);
    found.push({failure, directory});
    emit({type: 'failure', failure, directory});
    if (options.shrinkRuns > 0) {
      emit({type: 'log', message: `shrinking ${failure.signature}`});
      try {
        const minimized = await shrink(
          scenario,
          async candidate => fails(candidate, failure.signature),
          {
            maxRuns: options.shrinkRuns,
            deadline,
            onProgress: (_, shrinkRuns) =>
              emit({
                type: 'log',
                message: `${failure.signature}: shrunk after ${shrinkRuns} runs`,
              }),
          },
        );
        writeReport(directory, {input, scenario, failure, result, minimized});
      } catch (error: unknown) {
        logError(`could not shrink ${failure.signature}`, error);
      }
    }
  };

  const run = async (input: Uint8Array, isSeed: boolean) => {
    let scenario: Scenario;
    let result: RunResult;
    try {
      scenario = decode(input);
      result = await runScenario(scenario);
    } catch (error: unknown) {
      logError('the runner itself failed', error);
      return;
    }
    runs++;
    bundlesCompared += result.stats.bundlesCompared;
    errorsCompared += result.stats.errorsCompared;
    if (addFeatures(result) && !isSeed) {
      corpus.push(input);
      try {
        fs.writeFileSync(
          path.join(corpusDir, `${hash(input)}.bin`),
          Buffer.from(input),
        );
      } catch (error: unknown) {
        logError('could not write the corpus input', error);
      }
    }
    for (const failure of result.failures) {
      if (!seen.has(failure.signature)) {
        await report(input, scenario, failure, result);
      }
    }
    progress();
  };

  const runWorkers = (worker: () => Promise<void>) =>
    Promise.all(Array.from({length: options.jobs}, worker));
  const seedCount = corpus.length;
  if (seedCount > 0) {
    let nextSeed = 0;
    await runWorkers(async () => {
      while (nextSeed < seedCount && Date.now() < deadline) {
        await run(corpus[nextSeed++], true);
      }
    });
  }

  await runWorkers(async () => {
    while (Date.now() < deadline) {
      const input =
        corpus.length > 0 && randomInt(3) !== 0
          ? mutate(corpus[randomInt(corpus.length)], corpus)
          : new Uint8Array(crypto.randomBytes(options.inputLength));
      await run(input, false);
    }
  });
  return {runs, failures: found};
}

/** Whether a scenario fails with the given signature. */
export async function fails(
  scenario: Scenario,
  signature: string,
): Promise<boolean> {
  const result = await runScenario(scenario);
  return result.failures.some(failure => failure.signature === signature);
}

function hash(bytes: Uint8Array): string {
  return crypto.createHash('sha1').update(Buffer.from(bytes)).digest('hex');
}

function safeReaddir(dir: string): Array<string> {
  try {
    return fs
      .readdirSync(dir)
      .filter(file => fs.statSync(path.join(dir, file)).isFile());
  } catch {
    return [];
  }
}
