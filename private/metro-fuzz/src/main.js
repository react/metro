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

import type {Failure} from './run/runScenario';

import PROPERTIES from './check/properties';
import {describeScenario, writeReport} from './report';
import runScenario from './run/runScenario';
import {readScenario} from './scenario/decode';
import fuzz, {fails} from './search/fuzz';
import shrink from './search/shrink';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';

const USAGE = `Usage: metro-fuzz <command> [options]

Commands:
  fuzz            Run random scenarios, writing new failures and an input corpus
    --out <dir>        Where to write corpus/ and failures/ (default: ./metro-fuzz-out)
    --corpus <dir>     Inputs to start from; repeatable
    --jobs <n>         Scenarios to run at once (default: a quarter of the CPUs)
    --duration <s>     How long to run, in seconds (default: forever)
    --known <file>     Failure signatures to ignore, one per line
    --shrink-runs <n>  Runs to spend shrinking each new failure (default: 200)
    --stats <file>     Append progress as JSON lines

  run <file>      Run one scenario (.json) or input (any other file) and
                  print its failures; exits 1 if there are any
    --keep             Keep the scenario's directory afterwards

  shrink <file>   Shrink a scenario or input that fails, writing a report
    --signature <s>    The failure to preserve (default: the first)
    --out <dir>        Where to write the report (default: ./metro-fuzz-shrunk)
    --runs <n>         Runs to spend (default: 200)

  print <file>    Describe a scenario or input
  properties      List the expectations the fuzzer checks
`;

export async function main(argv: ReadonlyArray<string>): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'fuzz':
      return fuzzCommand(rest);
    case 'run':
      return runCommand(rest);
    case 'shrink':
      return shrinkCommand(rest);
    case 'print': {
      const {positionals} = parseArgs({
        args: [...rest],
        allowPositionals: true,
      });
      process.stdout.write(
        describeScenario(readScenario(required(positionals[0]))),
      );
      return 0;
    }
    case 'properties':
      for (const property of PROPERTIES) {
        process.stdout.write(
          `${property.id}\n  ${property.expectation}\n  Basis: ${property.basis}\n\n`,
        );
      }
      return 0;
    default:
      process.stderr.write(USAGE);
      return command == null || command === 'help' || command === '--help'
        ? 0
        : 2;
  }
}

async function fuzzCommand(args: ReadonlyArray<string>): Promise<number> {
  const {values} = parseArgs({
    args: [...args],
    options: {
      out: {type: 'string', default: 'metro-fuzz-out'},
      corpus: {type: 'string', multiple: true, default: [] as Array<string>},
      jobs: {type: 'string'},
      duration: {type: 'string'},
      known: {type: 'string'},
      'shrink-runs': {type: 'string', default: '200'},
      stats: {type: 'string'},
    },
  });
  const jobs =
    values.jobs == null
      ? Math.max(1, Math.floor(os.availableParallelism() / 4))
      : Number(values.jobs);
  if (!Number.isSafeInteger(jobs) || jobs < 1) {
    process.stderr.write('--jobs must be a positive integer.\n');
    return 2;
  }
  const durationMs =
    values.duration == null ? Infinity : Number(values.duration) * 1000;
  if (
    values.duration != null &&
    (!Number.isFinite(durationMs) || durationMs < 1)
  ) {
    process.stderr.write(
      '--duration must be a finite number of seconds, at least 0.001.\n',
    );
    return 2;
  }
  const shrinkRuns = Number(values['shrink-runs']);
  if (
    values['shrink-runs']?.trim() === '' ||
    !Number.isSafeInteger(shrinkRuns) ||
    shrinkRuns < 0
  ) {
    process.stderr.write('--shrink-runs must be a non-negative integer.\n');
    return 2;
  }
  const outputDir = path.resolve(String(values.out));
  const known = new Set(
    values.known == null
      ? []
      : fs
          .readFileSync(String(values.known), 'utf8')
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '' && !line.startsWith('#')),
  );
  const statsFile = values.stats == null ? null : String(values.stats);
  const startTime = Date.now();
  // A long campaign outlives a bug in the fuzzer's own handling of one run.
  process.on('uncaughtException', error => {
    process.stderr.write(
      `uncaught error in the fuzzer: ${String(error?.stack ?? error)}\n`,
    );
  });
  process.on('unhandledRejection', error => {
    process.stderr.write(
      `unhandled rejection in the fuzzer: ${String(error?.stack ?? error)}\n`,
    );
  });
  const result = await fuzz({
    jobs,
    durationMs,
    corpusDirs: (values.corpus ?? []).map(String),
    outputDir,
    inputLength: 4096,
    knownSignatures: known,
    shrinkRuns,
    onEvent: event => {
      if (event.type === 'log') {
        process.stderr.write(`${event.message}\n`);
      } else if (event.type === 'failure') {
        process.stderr.write(
          `FAILURE ${event.failure.signature} -> ${event.directory}\n`,
        );
      } else if (statsFile != null) {
        fs.appendFileSync(
          statsFile,
          JSON.stringify({time: (Date.now() - startTime) / 1000, ...event}) +
            '\n',
        );
      }
    },
  });
  process.stderr.write(
    `${result.runs} scenarios, ${result.failures.length} new failures\n`,
  );
  return 0;
}

async function runCommand(args: ReadonlyArray<string>): Promise<number> {
  const {values, positionals} = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {keep: {type: 'boolean', default: false}},
  });
  const result = await runScenario(readScenario(required(positionals[0])), {
    keepWorkspace: values.keep === true,
    onLog: line => process.stderr.write(line + '\n'),
  });
  printFailures(result.failures);
  process.stderr.write(`${JSON.stringify(result.stats)}\n`);
  if (result.workspaceRoot != null) {
    process.stderr.write(`Kept ${result.workspaceRoot}\n`);
  }
  return result.failures.length > 0 ? 1 : 0;
}

async function shrinkCommand(args: ReadonlyArray<string>): Promise<number> {
  const {values, positionals} = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      signature: {type: 'string'},
      out: {type: 'string', default: 'metro-fuzz-shrunk'},
      runs: {type: 'string', default: '200'},
    },
  });
  const maxRuns = Number(values.runs);
  if (
    values.runs?.trim() === '' ||
    !Number.isSafeInteger(maxRuns) ||
    maxRuns < 1
  ) {
    process.stderr.write('--runs must be a positive integer.\n');
    return 2;
  }
  const scenario = readScenario(required(positionals[0]));
  const result = await runScenario(scenario);
  const failure =
    values.signature == null
      ? result.failures[0]
      : result.failures.find(f => f.signature === values.signature);
  if (failure == null) {
    process.stderr.write('The scenario does not fail that way.\n');
    printFailures(result.failures);
    return 1;
  }
  const minimized = await shrink(
    scenario,
    candidate => fails(candidate, failure.signature),
    {
      maxRuns,
      onProgress: (best, runs) =>
        process.stderr.write(
          `after ${runs} runs: ${best.steps.length} steps, ${best.files.length} files\n`,
        ),
    },
  );
  const directory = path.resolve(String(values.out));
  writeReport(directory, {input: null, scenario, failure, result, minimized});
  process.stderr.write(`Wrote ${directory}\n`);
  return 0;
}

function printFailures(failures: ReadonlyArray<Failure>): void {
  for (const failure of failures) {
    process.stdout.write(
      `FAILURE ${failure.signature} (after step ${failure.step + 1})\n${failure.message}\n\n`,
    );
  }
}

function required(value: ?string): string {
  if (value == null) {
    process.stderr.write(USAGE);
    process.exit(2);
    throw new Error('unreachable');
  }
  return value;
}
