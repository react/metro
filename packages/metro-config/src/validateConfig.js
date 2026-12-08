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

import type {Issue} from './schema';

import {configSchema} from './configSchema';
import getDefaultConfig from './defaults';
import {isPlainObject} from './schema';
import {inspect, styleText} from 'node:util';

/**
 * Validates a config against `InputConfigT`, printing a warning for each
 * issue and throwing if any issue is an error.
 *
 * Errors are only the issues that `jest-validate` also rejected, so that a
 * config that loaded with it still loads.
 */
export function validateConfig(config: unknown): void {
  const issues: Array<Issue> = [];
  configSchema.validate(config, [], issues);
  // `jest-validate` also rejected `maxWorkers: undefined`, which replaces the
  // default and disables workers.
  if (
    isPlainObject(config) &&
    Object.hasOwn(config, 'maxWorkers') &&
    // `null` is already reported by the schema.
    // eslint-disable-next-line lint/strictly-null
    config.maxWorkers === undefined
  ) {
    issues.push({
      kind: 'type',
      path: ['maxWorkers'],
      expects: 'number',
      input: undefined,
    });
  }

  const errors = [];
  for (const issue of issues) {
    // `jest-validate` allowed a top-level "//" comment, as in package.json.
    if (issue.path.join('.') === '//') {
      continue;
    }
    if (issue.kind === 'type' && wasRejected(issue)) {
      errors.push(issue);
    } else {
      console.warn(
        format(
          'yellow',
          'Validation Warning',
          [issue],
          issue.kind === 'type'
            ? 'This will be an error in a future version of Metro.'
            : 'This is probably a typing mistake. Fixing it will remove this message.',
        ),
      );
    }
  }
  if (errors.length > 0) {
    const error = new Error(format('red', 'Validation Error', errors));
    // Printed as the message alone.
    error.name = '';
    error.stack = error.message;
    throw error;
  }
}

const UNCHECKED_SECTIONS: ReadonlySet<string | number> = new Set([
  'reporter',
  'resolver',
  'transformer',
]);

/**
 * Whether `jest-validate` rejected the value at the issue's path. It compared
 * each non-null value with the default at the same path by
 * `Object.prototype.toString`, except that any two functions matched and
 * `maxWorkers` had to be a number or a string. It looked inside nested
 * objects, but not arrays or `UNCHECKED_SECTIONS`.
 */
function wasRejected({path, input}: Issue): boolean {
  if (path.length === 1 && path[0] === 'maxWorkers') {
    return typeof input !== 'number' && typeof input !== 'string';
  }
  if (path.length > 1 && UNCHECKED_SECTIONS.has(path[0])) {
    return false;
  }
  let expected: unknown = getDefaultConfig.getDefaultValues();
  for (const key of path) {
    if (
      typeof key !== 'string' ||
      !isPlainObject(expected) ||
      !Object.hasOwn(expected, key)
    ) {
      return false;
    }
    expected = expected[key];
  }
  return (
    input != null &&
    !(typeof input === 'function' && typeof expected === 'function') &&
    {}.toString.call(input) !== {}.toString.call(expected)
  );
}

function levenshtein(a: string, b: string): number {
  let previous = Array.from({length: b.length + 1}, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

function formatIssue(issue: Issue): string {
  const option = styleText('bold', JSON.stringify(issue.path.join('.')));
  const value = inspect(issue.input, {breakLength: Infinity, depth: 2});
  if (issue.kind === 'unknown-key') {
    const key = String(issue.path.at(-1));
    const suggestion = issue.knownKeys.find(
      known => levenshtein(known, key) < 3,
    );
    return (
      `  Unknown option ${option} with value ${value} was found.` +
      (suggestion != null
        ? ` Did you mean ${styleText('bold', JSON.stringify(suggestion))}?`
        : '')
    );
  }
  return [
    `  Option ${option} must be of type:`,
    `    ${styleText(['bold', 'green'], issue.expects)}`,
    '  but instead received:',
    `    ${styleText(['bold', 'red'], value)}`,
  ].join('\n');
}

function format(
  color: 'red' | 'yellow',
  title: string,
  issues: ReadonlyArray<Issue>,
  comment?: string,
): string {
  return styleText(
    color,
    `${styleText('bold', `● ${title}`)}:\n\n` +
      issues.map(formatIssue).join('\n\n') +
      (comment != null ? `\n  ${comment}` : '') +
      '\n',
  );
}
