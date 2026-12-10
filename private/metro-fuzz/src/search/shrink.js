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

import type {Content, Entry, Scenario, Step} from '../scenario/types';

import {renderMetroConfig} from '../scenario/config';

/** Whether a candidate still fails in the way being shrunk. */
export type IsInteresting = (scenario: Scenario) => Promise<boolean>;

export type ShrinkOptions = Readonly<{
  maxRuns: number,
  // A time after which no more candidates are tried.
  deadline?: number,
  onProgress?: (scenario: Scenario, runs: number) => void,
}>;

/**
 * Shrinks a failing scenario to one that is as small as it can make it and
 * still fails the same way. It knows nothing about the failure: it tries
 * removing steps, files, servers, bundles and lines of files, and simplifying
 * the configuration, keeping each change after which the scenario still
 * fails.
 */
export default async function shrink(
  initial: Scenario,
  isInteresting: IsInteresting,
  options: ShrinkOptions,
): Promise<Scenario> {
  let best = initial;
  let runs = 0;
  const {deadline} = options;
  const outOfBudget = () =>
    runs >= options.maxRuns || (deadline != null && Date.now() > deadline);
  const attempt = async (candidate: Scenario): Promise<boolean> => {
    if (outOfBudget()) {
      return false;
    }
    runs++;
    if (await isInteresting(candidate)) {
      best = candidate;
      options.onProgress?.(best, runs);
      return true;
    }
    return false;
  };

  let progress = true;
  while (progress && !outOfBudget()) {
    progress = false;
    progress =
      (await removeChunks(
        () => best.steps,
        steps => ({...best, steps}),
        attempt,
      )) || progress;
    progress = (await removeSubjects(() => best, attempt)) || progress;
    progress = (await removeTargets(() => best, attempt)) || progress;
    progress =
      (await removeChunks(
        () => best.cli,
        cli => ({...best, cli}),
        attempt,
      )) || progress;
    progress =
      (await removeChunks(
        () => best.files,
        files => ({...best, files}),
        attempt,
      )) || progress;
    progress = (await simplifyConfig(() => best, attempt)) || progress;
    progress = (await removeLines(() => best, attempt)) || progress;
  }
  return best;
}

/**
 * Removes runs of elements, halving their length down to single elements, as
 * delta debugging does.
 */
async function removeChunks<T>(
  get: () => ReadonlyArray<T>,
  rebuild: (items: ReadonlyArray<T>) => Scenario,
  attempt: (scenario: Scenario) => Promise<boolean>,
): Promise<boolean> {
  let progress = false;
  let size = Math.max(1, Math.floor(get().length / 2));
  let lastPass = false;
  while (!lastPass) {
    lastPass = size === 1;
    let start = 0;
    while (start < get().length) {
      const items = get();
      const candidate = [
        ...items.slice(0, start),
        ...items.slice(start + size),
      ];
      if (
        candidate.length < items.length &&
        (await attempt(rebuild(candidate)))
      ) {
        progress = true;
      } else {
        start += size;
      }
    }
    size = Math.max(1, Math.floor(size / 2));
  }
  return progress;
}

async function removeSubjects(
  get: () => Scenario,
  attempt: (scenario: Scenario) => Promise<boolean>,
): Promise<boolean> {
  let progress = false;
  for (let index = get().subjects.length - 1; index >= 0; index--) {
    const scenario = get();
    if (scenario.subjects.length <= 1 || index >= scenario.subjects.length) {
      continue;
    }
    const steps: Array<Step> = [];
    for (const step of scenario.steps) {
      if (
        step.type === 'request' ||
        step.type === 'kill' ||
        step.type === 'restart' ||
        step.type === 'connect' ||
        step.type === 'disconnect' ||
        step.type === 'log' ||
        step.type === 'hot-message'
      ) {
        if (step.subject === index) {
          continue;
        }
        if (step.subject > index) {
          steps.push({...step, subject: step.subject - 1});
          continue;
        }
      }
      steps.push(step);
    }
    progress =
      (await attempt({
        ...scenario,
        subjects: scenario.subjects.filter((_, i) => i !== index),
        steps,
      })) || progress;
  }
  return progress;
}

async function removeTargets(
  get: () => Scenario,
  attempt: (scenario: Scenario) => Promise<boolean>,
): Promise<boolean> {
  let progress = false;
  for (let index = get().targets.length - 1; index >= 0; index--) {
    const scenario = get();
    if (index >= scenario.targets.length) {
      continue;
    }
    const steps: Array<Step> = [];
    for (const step of scenario.steps) {
      if (step.type === 'request' || step.type === 'connect') {
        if (step.target === index) {
          continue;
        }
        if (step.target > index) {
          steps.push({...step, target: step.target - 1});
          continue;
        }
      }
      steps.push(step);
    }
    progress =
      (await attempt({
        ...scenario,
        targets: scenario.targets.filter((_, i) => i !== index),
        cli: scenario.cli
          .filter(probe => probe.target !== index)
          .map(probe =>
            probe.target > index ? {...probe, target: probe.target - 1} : probe,
          ),
        steps,
      })) || progress;
  }
  return progress;
}

// Each option the configuration names is simplified to Metro's default, by
// leaving it out.
async function simplifyConfig(
  get: () => Scenario,
  attempt: (scenario: Scenario) => Promise<boolean>,
): Promise<boolean> {
  let progress = false;
  for (const optionPath of Object.keys(get().config)) {
    const scenario = get();
    if (scenario.config[optionPath] == null) {
      continue;
    }
    const config: {[optionPath: string]: string} = {...scenario.config};
    delete config[optionPath];
    progress =
      (await attempt({
        ...scenario,
        config,
        files: scenario.files.map(entry =>
          entry.kind === 'file' && entry.path === 'project/metro.config.js'
            ? {...entry, content: renderMetroConfig(config)}
            : entry,
        ),
      })) || progress;
  }
  return progress;
}

/**
 * Removes lines from the text contents of files and writes, longest files
 * first, in runs halving down to single lines.
 */
async function removeLines(
  get: () => Scenario,
  attempt: (scenario: Scenario) => Promise<boolean>,
): Promise<boolean> {
  let progress = false;
  const textOf = (content: Content) =>
    typeof content === 'string' &&
    !content.startsWith('// Generated by metro-fuzz')
      ? content
      : null;
  const locations: Array<['file' | 'step', number]> = [];
  get().files.forEach((entry, i) => {
    if (entry.kind === 'file' && textOf(entry.content) != null) {
      locations.push(['file', i]);
    }
  });
  get().steps.forEach((step, i) => {
    if (step.type === 'write' && textOf(step.content) != null) {
      locations.push(['step', i]);
    }
  });
  for (const [kind, index] of locations) {
    const read = (): ?string => {
      const scenario = get();
      const item =
        kind === 'file' ? scenario.files[index] : scenario.steps[index];
      return item?.kind === 'file' || item?.type === 'write'
        ? textOf(item.content)
        : null;
    };
    const replace = (text: string): Scenario => {
      const scenario = get();
      if (kind === 'file') {
        return {
          ...scenario,
          files: scenario.files.map((entry, i): Entry =>
            i === index && entry.kind === 'file'
              ? {...entry, content: text}
              : entry,
          ),
        };
      }
      return {
        ...scenario,
        steps: scenario.steps.map((step, i): Step =>
          i === index && step.type === 'write'
            ? {...step, content: text}
            : step,
        ),
      };
    };
    const text = read();
    if (text == null || !text.includes('\n')) {
      continue;
    }
    progress =
      (await removeChunks(
        () => {
          const current = read();
          return current == null || current === '' ? [] : current.split('\n');
        },
        lines => replace(lines.join('\n')),
        attempt,
      )) || progress;
  }
  return progress;
}
