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

import type {Scenario} from './types';

import Choices from '../Choices';
import generateScenario from './generate';
import fs from 'node:fs';

/** The scenario an input stands for. */
export function decode(input: Uint8Array): Scenario {
  return generateScenario(new Choices(input));
}

/**
 * Reads a scenario from a file: either JSON, as written in a report, or an
 * input to decode.
 */
export function readScenario(filePath: string): Scenario {
  const bytes = fs.readFileSync(filePath);
  if (filePath.endsWith('.json')) {
    const scenario: Scenario = JSON.parse(bytes.toString());
    // Options added since the scenario was written take their defaults.
    return {
      ...scenario,
      subjects: scenario.subjects.map(subject => ({
        ...subject,
        terminal: subject.terminal ?? false,
      })),
      cli: scenario.cli ?? [],
    };
  }
  return decode(new Uint8Array(bytes));
}
