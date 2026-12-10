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

import type {Failure, RunResult} from './run/runScenario';
import type {Content, Scenario} from './scenario/types';

import PROPERTIES from './check/properties';
import {bundlePath} from './run/probes';
import {describeStep} from './run/runScenario';
import fs from 'node:fs';
import path from 'node:path';

export type Report = Readonly<{
  input: ?Uint8Array,
  scenario: Scenario,
  failure: Failure,
  result: RunResult,
  minimized: ?Scenario,
}>;

/**
 * Writes everything needed to understand and reproduce a failure:
 *
 *   README.md       What failed, and the smallest scenario that fails so.
 *   failure.json    The failure, as the runner reported it.
 *   scenario.json   The scenario that first failed.
 *   minimized.json  The smallest scenario found that fails the same way.
 *   input.bin       The input the first scenario was decoded from.
 *   log.txt         What happened, step by step, in the first failing run.
 */
export function writeReport(directory: string, report: Report): void {
  fs.mkdirSync(directory, {recursive: true});
  const write = (name: string, content: string | Uint8Array) =>
    fs.writeFileSync(
      path.join(directory, name),
      typeof content === 'string' ? content : Buffer.from(content),
    );
  if (report.input != null) {
    write('input.bin', report.input);
  }
  write('scenario.json', JSON.stringify(report.scenario, null, 2) + '\n');
  if (report.minimized != null) {
    write('minimized.json', JSON.stringify(report.minimized, null, 2) + '\n');
  }
  write('failure.json', JSON.stringify(report.failure, null, 2) + '\n');
  write('log.txt', report.result.log.join('\n') + '\n');
  write('README.md', describeFailure(report));
}

export function describeFailure(report: Report): string {
  const {failure} = report;
  const property = PROPERTIES.find(p => p.id === failure.property);
  const scenario = report.minimized ?? report.scenario;
  const file = report.minimized != null ? 'minimized.json' : 'scenario.json';
  return [
    `# ${failure.signature}`,
    '',
    property != null ? `**Expected:** ${property.expectation}` : '',
    '',
    property != null ? `**Basis:** ${property.basis}` : '',
    '',
    '## What happened',
    '',
    `After step ${failure.step + 1}:`,
    '',
    fence(failure.message),
    '',
    '## To reproduce',
    '',
    fence(`metro-fuzz run ${file}`, 'sh'),
    '',
    describeScenario(scenario),
  ].join('\n');
}

/** A scenario, as a list of files and steps someone can follow by hand. */
export function describeScenario(scenario: Scenario): string {
  const lines = ['## Scenario', ''];
  lines.push(
    'The scenario directory holds the project root (`project/`), a watch ' +
      'folder (`shared/`, if the configuration watches it) and a directory ' +
      'Metro is not told about (`outside/`). Every server loads ' +
      '`project/metro.config.js`.',
    '',
    '### Servers under test',
    '',
  );
  scenario.subjects.forEach((subject, index) => {
    lines.push(`- subject-${index}: \`${JSON.stringify(subject)}\``);
  });
  lines.push('', '### Bundles compared with a fresh build', '');
  for (const target of scenario.targets) {
    lines.push(`- \`${bundlePath(target, scenario, 'bundle')}\``);
  }
  lines.push('', '### Initial files', '');
  for (const entry of scenario.files) {
    if (entry.kind === 'file') {
      lines.push(`\`${entry.path}\`:`, '', describeContent(entry.content), '');
    } else if (entry.kind === 'symlink') {
      lines.push(`\`${entry.path}\` → \`${entry.target}\` (symlink)`, '');
    } else {
      lines.push(`\`${entry.path}/\` (empty directory)`, '');
    }
  }
  lines.push('### Steps', '');
  scenario.steps.forEach((step, index) => {
    lines.push(`${index + 1}. ${describeStep(step)}`);
    if (step.type === 'write') {
      lines.push('', indent(describeContent(step.content), 3), '');
    }
  });
  return lines.join('\n') + '\n';
}

function describeContent(content: Content): string {
  if (typeof content !== 'string') {
    return `(${Buffer.from(content.base64, 'base64').length} bytes, base64: \`${content.base64.slice(0, 120)}\`)`;
  }
  if (content.length > 4000) {
    return fence(
      content.slice(0, 4000) + `\n… (${content.length} characters in all)`,
    );
  }
  return fence(content);
}

function fence(text: string, language: string = ''): string {
  const longestRun = Math.max(
    2,
    ...(text.match(/`+/g) ?? []).map(run => run.length),
  );
  const marker = '`'.repeat(longestRun + 1);
  return `${marker}${language}\n${text.replace(/\n$/, '')}\n${marker}`;
}

function indent(text: string, spaces: number): string {
  return text
    .split('\n')
    .map(line => ' '.repeat(spaces) + line)
    .join('\n');
}
