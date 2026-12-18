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

import Choices from '../../Choices';
import {allowsRequireContext} from '../config';
import {decode} from '../decode';
import {parse} from '@babel/parser';
import crypto from 'node:crypto';

const INPUTS = Array.from({length: 200}, (_, i) =>
  i === 0 ? new Uint8Array(0) : new Uint8Array(crypto.randomBytes(64 * i)),
);

describe('decoded scenarios', () => {
  test.each(INPUTS.map((input, i) => [i, input]))(
    'input %i is a runnable scenario',
    (_, input) => {
      const scenario = decode(input);
      // Scenarios are plain JSON, so that reports can be rerun.
      expect(JSON.parse(JSON.stringify(scenario))).toEqual(scenario);
      expect(scenario.subjects.length).toBeGreaterThan(0);

      const config = scenario.files.find(
        entry => entry.path === 'project/metro.config.js',
      );
      expect(config?.kind).toBe('file');
      const content = config?.kind === 'file' ? config.content : null;
      expect(typeof content).toBe('string');
      if (typeof content === 'string') {
        expect(() => parse(content, {sourceType: 'script'})).not.toThrow();
      }

      for (const step of scenario.steps) {
        if (step.subject != null) {
          expect(step.subject).toBeLessThan(scenario.subjects.length);
        }
        if (step.type === 'request' || step.type === 'connect') {
          expect(step.target).toBeLessThan(scenario.targets.length);
        }
      }
      // Subjects are killed only while running and restarted only once
      // killed, and they all run again by the end.
      const running = scenario.subjects.map(() => true);
      for (const step of scenario.steps) {
        if (step.type === 'kill') {
          expect(running[step.subject]).toBe(true);
          running[step.subject] = false;
        } else if (step.type === 'restart') {
          expect(running[step.subject]).toBe(false);
          running[step.subject] = true;
        }
      }
      expect(running.every(Boolean)).toBe(true);
      // Every scenario ends with everything checked.
      expect(scenario.steps.map(step => step.type)).toContain('settle');
    },
  );

  test('the same input decodes to the same scenario', () => {
    const input = new Uint8Array(crypto.randomBytes(4096));
    expect(decode(input)).toEqual(decode(input));
  });

  test('an empty input decodes to the simplest scenario', () => {
    const scenario = decode(new Uint8Array(0));
    expect(scenario.steps.filter(step => step.type !== 'settle')).toEqual([]);
    expect(scenario.config).toEqual({});
    expect(new Choices(new Uint8Array(0)).int(10)).toBe(0);
  });
});

// A deterministic input of 4 KiB for each seed.
function decodeSeed(seed: number) {
  return decode(
    new Uint8Array(
      Buffer.concat(
        Array.from({length: 128}, (_, i) =>
          crypto.createHash('sha256').update(`${seed}:${i}`).digest(),
        ),
      ),
    ),
  );
}

const seeds = Array.from({length: 256}, (_, i) => i);

test('initial files and symlinks are not also directories', () => {
  const conflicts = seeds.flatMap(seed => {
    const paths = decodeSeed(seed).files.map(entry => entry.path.toLowerCase());
    return paths
      .filter(file => paths.some(other => other.startsWith(file + '/')))
      .map(file => ({seed, path: file}));
  });
  expect(conflicts).toEqual([]);
});

test('bundle entries exclude build tooling files', () => {
  const tooling = new Set([
    'metro.config.js',
    'babel.config.js',
    'hasteImpl.js',
    'polyfill.js',
  ]);
  const invalid = seeds.flatMap(seed =>
    decodeSeed(seed).targets.filter(target => tooling.has(target.entry)),
  );
  expect(invalid).toEqual([]);
});

test('module edits use the current require.context setting', () => {
  const invalid = [];
  for (const seed of seeds) {
    const scenario = decodeSeed(seed);
    let allowRequireContext = allowsRequireContext(scenario.config);
    for (const step of scenario.steps) {
      if (step.type !== 'write' || typeof step.content !== 'string') {
        continue;
      }
      if (step.path === 'project/metro.config.js') {
        allowRequireContext = step.content.includes(
          '"transformer.unstable_allowRequireContext": "on"',
        );
      } else if (
        !allowRequireContext &&
        step.content.includes('require.context("')
      ) {
        invalid.push(seed);
        break;
      }
    }
  }
  expect(invalid).toEqual([]);
});

test('module imports name sibling dotfiles with relative specifiers', () => {
  const invalid = [];
  for (const seed of seeds) {
    if (
      decodeSeed(seed).files.some(
        entry =>
          entry.kind === 'file' &&
          typeof entry.content === 'string' &&
          /(?:from |require(?:\.resolveWeak)?\(|import\()"\.hidden/.test(
            entry.content,
          ),
      )
    ) {
      invalid.push(seed);
    }
  }
  expect(invalid).toEqual([]);
});
