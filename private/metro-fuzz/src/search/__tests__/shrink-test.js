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

import type {Scenario} from '../../scenario/types';

import Choices from '../../Choices';
import generateScenario from '../../scenario/generate';
import shrink from '../shrink';

test('shrinks without knowing the failure to what it depends on', async () => {
  let scenario = generateScenario(new Choices(new Uint8Array(4096).fill(250)));
  const marker = 'MARKER';
  scenario = {
    ...scenario,
    steps: [
      ...scenario.steps,
      {
        type: 'write',
        path: 'project/a.js',
        content: `x\n${marker}\ny\n`,
        method: 'in-place',
      },
      ...scenario.steps,
    ],
  };
  // A stand-in for a failure that needs the marker to be written.
  const isInteresting = async (candidate: typeof scenario) =>
    candidate.steps.some(
      step =>
        step.type === 'write' &&
        typeof step.content === 'string' &&
        step.content.includes(marker),
    );

  const shrunk = await shrink(scenario, isInteresting, {maxRuns: 10_000});

  expect(shrunk.steps).toEqual([
    {type: 'write', path: 'project/a.js', content: marker, method: 'in-place'},
  ]);
  expect(shrunk.subjects).toHaveLength(1);
  expect(shrunk.targets).toHaveLength(0);
  expect(shrunk.cli).toEqual([]);
  expect(shrunk.files).toEqual([]);
});

test('does not retry an unchanged candidate after shrinking text to empty', async () => {
  const scenario = {
    ...generateScenario(new Choices(new Uint8Array(0))),
    steps: [
      {
        type: 'write' as const,
        path: 'project/a.js',
        content: 'x\ny',
        method: 'in-place' as const,
      },
    ],
  };
  const isInteresting = jest.fn(
    async (candidate: Scenario) => candidate.steps.length > 0,
  );

  const shrunk = await shrink(scenario, isInteresting, {maxRuns: 1000});

  expect(shrunk.steps).toEqual([{...scenario.steps[0], content: ''}]);
  expect(isInteresting.mock.calls.length).toBeLessThan(1000);
});
