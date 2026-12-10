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

import type {CanonicalOutput} from '../check/canonicalBundle';
import type {Difference} from '../check/checks';
import type {Scenario, Step} from '../scenario/types';
import type {Response} from './http';
import type {Observation} from './probes';

import {canonicalize} from '../check/canonicalBundle';
import {
  checkMultipart,
  checkNotModified,
  checkTerminalOutput,
  compareCli,
  compareObservations,
  findInconsistentCacheKey,
  normalizeError,
} from '../check/checks';
import HmrApp from '../hmr/HmrApp';
import {
  forwardsClientLogs,
  globalPrefixOf,
  watchesSharedFolder,
} from '../scenario/config';
import {request} from './http';
import MetroProcess from './MetroProcess';
import {bundlePath, entryFileOf, observe, runCli} from './probes';
import {readCacheLog} from './RecordingStore';
import Workspace, {STATE_DIR} from './Workspace';
import {execFile} from 'node:child_process';
import path from 'node:path';

export type Failure = Readonly<{
  // Which documented expectation failed; see `check/properties.js`.
  property: string,
  // Identifies the failure for deduplication and shrinking: the property and
  // a coarse description of how it failed, with nothing specific to one run.
  signature: string,
  message: string,
  // The step after which it was detected, or -1 outside the steps.
  step: number,
}>;

export type RunStats = {
  settles: number,
  comparisons: number,
  bundlesCompared: number,
  errorsCompared: number,
  appsCompared: number,
  transientDifferences: number,
  durationMs: number,
};

export type RunResult = Readonly<{
  failures: ReadonlyArray<Failure>,
  // Coarse descriptions of what happened (outcomes of builds, file system
  // operations, server events), so the fuzzer can keep inputs that make
  // Metro do something new.
  features: ReadonlySet<string>,
  stats: RunStats,
  log: ReadonlyArray<string>,
  workspaceRoot: ?string,
}>;

export type RunOptions = Readonly<{
  keepWorkspace?: boolean,
  onLog?: (line: string) => void,
}>;

const READY_TIMEOUT_MS = 60_000;
const COOKIE_TIMEOUT_MS = 30_000;
const BACKGROUND_REQUEST_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 10_000;
const HMR_UPDATE_TIMEOUT_MS = 15_000;
// A difference that persists through these waits, each followed by a fresh
// confirmation that the subject has seen every change, is reported.
const RETRY_DELAYS_MS = [500, 2000];

/**
 * Runs a scenario against real Metro servers and returns every documented
 * expectation that failed.
 */
export default function runScenario(
  scenario: Scenario,
  options: RunOptions = {},
): Promise<RunResult> {
  return new ScenarioRun(scenario, options).run();
}

type ConnectedApp = {
  subject: number,
  target: number,
  app: HmrApp,
  // The subject's generation when the app loaded its bundle.
  generation: number,
};

type BackgroundRequest = {
  promise: Promise<Response>,
  description: string,
  isBundle: boolean,
  subject: number,
  generation: number,
  step: number,
};

class ScenarioRun {
  readonly scenario: Scenario;
  readonly options: RunOptions;
  readonly startTime: number = Date.now();
  readonly failures: Array<Failure> = [];
  readonly features: Set<string> = new Set();
  readonly log: Array<string> = [];
  readonly stats: RunStats = {
    settles: 0,
    comparisons: 0,
    bundlesCompared: 0,
    errorsCompared: 0,
    appsCompared: 0,
    transientDifferences: 0,
    durationMs: 0,
  };
  workspace: Workspace;
  subjects: Array<MetroProcess> = [];
  // Bumped whenever a subject is killed or restarted, so that a request in
  // flight at the time isn't expected to succeed.
  generations: Array<number> = [];
  readonly background: Array<BackgroundRequest> = [];
  readonly apps: Array<ConnectedApp> = [];
  // What each subject last served for each target, keyed `subject:target`.
  readonly served: Map<
    string,
    {output: CanonicalOutput, lastModified: ?string},
  > = new Map();
  referenceRuns: number = 0;
  // The step being run, the last step that edited a configuration file, and
  // the step after which each subject last started: a server reads its
  // configuration when it starts.
  currentStep: number = -1;
  lastConfigEdit: number = -1;
  startedAt: Array<number> = [];
  // Texts logged to each subject, with the subject's generation at the time.
  readonly logged: Array<{subject: number, generation: number, text: string}> =
    [];

  constructor(scenario: Scenario, options: RunOptions) {
    this.scenario = scenario;
    this.options = options;
  }

  async run(): Promise<RunResult> {
    this.workspace = await Workspace.create();
    try {
      this.note(`workspace ${this.workspace.root}`);
      for (const error of await this.workspace.materialize(
        this.scenario.files,
      )) {
        this.note(`setup: ${error}`);
      }
      this.subjects = this.scenario.subjects.map(
        (_, i) => new MetroProcess(`subject-${i}`),
      );
      this.generations = this.scenario.subjects.map(() => 0);
      this.scenario.subjects.forEach((_, index) => this.startSubject(index));

      for (const [index, step] of this.scenario.steps.entries()) {
        this.note(`step ${index + 1}: ${describeStep(step)}`);
        this.currentStep = index;
        if (pathsChangedBy(step).some(isConfigurationFile)) {
          this.lastConfigEdit = index;
        }
        await this.step(index, step);
      }
      await this.finish();
    } finally {
      await this.release();
    }
    this.stats.durationMs = Date.now() - this.startTime;
    return {
      failures: this.failures,
      features: this.features,
      stats: this.stats,
      log: this.log,
      workspaceRoot:
        this.options.keepWorkspace === true ? this.workspace.root : null,
    };
  }

  async step(index: number, step: Step): Promise<void> {
    const {scenario, subjects} = this;
    switch (step.type) {
      case 'write':
      case 'remove':
      case 'rename':
      case 'mkdir':
      case 'symlink':
      case 'touch':
      case 'chmod': {
        const error = await this.workspace.apply(step);
        if (error != null) {
          this.note(`  (${error})`);
          this.features.add(
            `fs-error:${step.type}:${error.split(': ').pop() ?? ''}`,
          );
        }
        break;
      }
      case 'sleep':
        await delay(step.ms);
        break;
      case 'request': {
        const port = subjects[step.subject]?.port();
        const target = scenario.targets[step.target];
        if (port == null || target == null) {
          this.note('  (skipped: the subject is not listening)');
          break;
        }
        const urlPath = bundlePath(target, scenario, step.kind);
        this.background.push({
          promise: request({
            port,
            path: urlPath,
            timeoutMs: BACKGROUND_REQUEST_TIMEOUT_MS,
            abortAfterMs: step.abortAfterMs,
          }),
          description: `subject-${step.subject} ${urlPath}`,
          isBundle: step.kind === 'bundle',
          subject: step.subject,
          generation: this.generations[step.subject],
          step: index,
        });
        break;
      }
      case 'settle':
        await this.settle(index);
        break;
      case 'kill':
        if (subjects[step.subject] != null) {
          this.generations[step.subject]++;
          await subjects[step.subject].kill(step.signal);
        }
        break;
      case 'restart':
        if (subjects[step.subject] != null) {
          if (subjects[step.subject].isRunning()) {
            this.generations[step.subject]++;
            await subjects[step.subject].stop(STOP_TIMEOUT_MS);
          }
          this.startSubject(step.subject);
        }
        break;
      case 'connect': {
        // An app connects once the server is up.
        if (subjects[step.subject]?.isRunning() === true) {
          await startupError(subjects[step.subject]);
        }
        const connected = this.connect(step.subject, step.target);
        if (connected == null) {
          this.note('  (skipped: no server, or not a development bundle)');
        } else {
          this.apps.push(connected);
        }
        break;
      }
      case 'hot-message': {
        if (subjects[step.subject]?.isRunning() === true) {
          await startupError(subjects[step.subject]);
        }
        const port = subjects[step.subject]?.port();
        if (port == null) {
          this.note('  (skipped: the subject is not listening)');
          break;
        }
        await sendHotMessage(port, step.message);
        break;
      }
      case 'log': {
        // An app logs once it has connected to a server that is up.
        if (subjects[step.subject]?.isRunning() === true) {
          await startupError(subjects[step.subject]);
        }
        const port = subjects[step.subject]?.port();
        if (port == null) {
          this.note('  (skipped: the subject is not listening)');
          break;
        }
        await sendLog(port, step.level, step.data);
        for (const text of step.data) {
          this.logged.push({
            subject: step.subject,
            generation: this.generations[step.subject],
            text,
          });
        }
        break;
      }
      case 'disconnect':
        for (let i = this.apps.length - 1; i >= 0; i--) {
          if (this.apps[i].subject === step.subject) {
            this.apps[i].app.close();
            this.apps.splice(i, 1);
          }
        }
        break;
    }
  }

  /**
   * Waits for every subject to see the file system as it is, then holds
   * everything they serve to what a fresh server serves.
   */
  async settle(stepIndex: number): Promise<void> {
    this.stats.settles++;
    await this.checkBackgroundRequests();
    for (const subject of this.subjects) {
      this.checkProcessEvents(subject, stepIndex);
    }

    const live = [];
    for (const [index, subject] of this.subjects.entries()) {
      if (subject.isRunning()) {
        const error = await startupError(subject);
        if (error != null) {
          this.note(`subject-${index} didn't start: ${firstLine(error)}`);
        } else if (this.startedAt[index] < this.lastConfigEdit) {
          this.note(
            `subject-${index} started before the configuration last changed`,
          );
        } else {
          live.push(index);
        }
      }
    }

    const reference = new MetroProcess('reference');
    reference.start(this.workspace.root, {
      kind: 'reference',
      runId: String(++this.referenceRuns),
    });
    try {
      await this.compareWithReference(reference, live, stepIndex);
    } finally {
      await reference.stop(STOP_TIMEOUT_MS);
    }
    this.checkProcessEvents(reference, stepIndex);
  }

  async compareWithReference(
    reference: MetroProcess,
    live: ReadonlyArray<number>,
    stepIndex: number,
  ): Promise<void> {
    const referenceError = await startupError(reference);
    const referencePort = reference.port();
    if (referenceError != null || referencePort == null) {
      this.note(
        `a fresh server doesn't start either: ${firstLine(referenceError ?? '')}`,
      );
    } else {
      for (const [index, subject] of this.subjects.entries()) {
        const error = subject.isRunning() ? await startupError(subject) : null;
        if (error != null && this.startedAt[index] >= this.lastConfigEdit) {
          this.fail({
            property: 'starts-like-a-fresh-server',
            signature: `starts-like-a-fresh-server:${normalizeError(error)}`,
            message: `subject-${index} (${JSON.stringify(this.scenario.subjects[index])}) failed to start, but a fresh server starts:\n${error}`,
            step: stepIndex,
          });
        }
      }
      const expected = new Map<number, Observation>();
      for (const [t, target] of this.scenario.targets.entries()) {
        const observation = await observe(referencePort, target, this.scenario);
        const {bundle} = observation;
        this.features.add(
          bundle.kind === 'error'
            ? `output:${bundle.status}:${bundle.type ?? ''}`
            : `output:${bundle.kind}`,
        );
        expected.set(t, observation);
      }
      for (const index of live) {
        await this.compareSubject(index, stepIndex, expected);
      }
      const freshApps = new Map<number, Promise<string>>();
      const observeFresh = (t: number) => {
        let observation = freshApps.get(t);
        if (observation == null) {
          const fresh = new HmrApp(
            referencePort,
            bundlePath(this.scenario.targets[t], this.scenario, 'bundle'),
            globalPrefixOf(this.scenario.config),
            false,
          );
          observation = fresh
            .load()
            .then(() => fresh.observe())
            .finally(() => fresh.close());
          freshApps.set(t, observation);
        }
        return observation;
      };
      for (const index of live) {
        await this.compareApps(index, stepIndex, expected, observeFresh);
      }
      await this.runCliProbes(stepIndex, expected);
    }
  }

  async compareSubject(
    index: number,
    stepIndex: number,
    expected: Map<number, Observation>,
  ): Promise<void> {
    const {scenario} = this;
    const subject = this.subjects[index];
    let differences: Array<[number, Difference]> = [];
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await delay(RETRY_DELAYS_MS[attempt - 1]);
      }
      const port = subject.port();
      if (port == null) {
        // It exited, which `checkProcessEvents` reports.
        this.note(`subject-${index} is no longer running`);
        return;
      }
      if (!(await this.waitForCookies(port))) {
        this.fail({
          property: 'watcher-observes-changes',
          signature: `watcher-observes-changes:${scenario.subjects[index].useWatchman ? 'watchman' : 'node'}`,
          message: `subject-${index} didn't observe a new file within ${COOKIE_TIMEOUT_MS}ms`,
          step: stepIndex,
        });
        return;
      }
      if (attempt === 0) {
        await this.checkNotModified(index, stepIndex, port, expected);
      }
      differences = [];
      const observations = new Map<number, Observation>();
      for (const [t, target] of scenario.targets.entries()) {
        const reference = expected.get(t);
        if (reference == null) {
          continue;
        }
        const actual = await observe(port, target, scenario);
        observations.set(t, actual);
        this.stats.comparisons++;
        if (reference.bundle.kind === 'bundle') {
          this.stats.bundlesCompared++;
        } else if (reference.bundle.kind === 'error') {
          this.stats.errorsCompared++;
        }
        const output = actual.bundle;
        if (output.kind === 'malformed') {
          this.fail({
            property: 'responses-are-well-formed',
            signature: `responses-are-well-formed:${normalizeError(output.reason)}`,
            message: `subject-${index}, ${bundlePath(target, scenario, 'bundle')}: ${output.reason}`,
            step: stepIndex,
          });
        }
        for (const difference of [
          ...compareObservations(actual, reference),
          checkMultipart(actual),
        ]) {
          if (difference != null) {
            differences.push([t, difference]);
          }
        }
      }
      if (differences.length === 0) {
        for (const [t, observation] of observations) {
          this.served.set(`${index}:${t}`, {
            output: observation.bundle,
            lastModified: observation.lastModified,
          });
        }
        if (attempt > 0) {
          this.stats.transientDifferences++;
          this.features.add('transient-difference');
          this.note(`subject-${index} caught up after ${attempt} retries`);
        } else {
          this.note(`subject-${index} matches a fresh build`);
        }
        return;
      }
    }
    for (const [t, difference] of differences) {
      this.fail({
        property: difference.property,
        signature: `${difference.property}:${difference.kind}`,
        message: `subject-${index} (${JSON.stringify(scenario.subjects[index])}), ${bundlePath(
          scenario.targets[t],
          scenario,
          'bundle',
        )}:\n${difference.description}`,
        step: stepIndex,
      });
    }
  }

  /**
   * Asks again for each bundle, with the `Last-Modified` date the subject
   * sent at the last settle, before asking for it plainly.
   */
  async checkNotModified(
    index: number,
    stepIndex: number,
    port: number,
    expected: Map<number, Observation>,
  ): Promise<void> {
    for (const [t, target] of this.scenario.targets.entries()) {
      const previous = this.served.get(`${index}:${t}`);
      const lastModified = previous?.lastModified;
      const reference = expected.get(t);
      if (
        previous == null ||
        lastModified == null ||
        lastModified === '' ||
        reference == null
      ) {
        continue;
      }
      const response = await request({
        port,
        path: bundlePath(target, this.scenario, 'bundle'),
        headers: {'If-Modified-Since': lastModified},
        timeoutMs: COOKIE_TIMEOUT_MS,
      });
      if (response.kind !== 'response') {
        continue;
      }
      const difference = checkNotModified(
        response.status,
        previous.output,
        reference.bundle,
      );
      if (difference != null) {
        this.fail({
          property: difference.property,
          signature: `${difference.property}:${difference.kind}`,
          message: `subject-${index}, ${bundlePath(target, this.scenario, 'bundle')}: ${difference.description}`,
          step: stepIndex,
        });
      }
    }
  }

  /**
   * An app that has applied every update must render as it would if it had
   * just loaded the bundle a fresh server serves.
   */
  async compareApps(
    index: number,
    stepIndex: number,
    expected: Map<number, Observation>,
    observeFresh: (target: number) => Promise<string>,
  ): Promise<void> {
    for (const [position, connected] of this.apps.entries()) {
      if (
        connected.subject !== index ||
        expected.get(connected.target)?.bundle.kind !== 'bundle'
      ) {
        continue;
      }
      let entry = connected;
      if (
        entry.generation !== this.generations[index] ||
        entry.app.loadError != null
      ) {
        // The subject restarted, or the app couldn't load the bundle: reload,
        // as a developer would.
        entry.app.close();
        const reconnected = this.connect(index, entry.target);
        if (reconnected == null) {
          continue;
        }
        this.apps[position] = reconnected;
        entry = reconnected;
      }
      const fresh = await observeFresh(entry.target);
      if (fresh.startsWith('<')) {
        // A fresh app can't run it either, so there is nothing to compare.
        continue;
      }
      this.stats.appsCompared++;
      let live = '';
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
        if (attempt > 0) {
          await delay(RETRY_DELAYS_MS[attempt - 1]);
        }
        const port = this.subjects[index].port();
        if (port == null || !(await this.waitForCookies(port))) {
          return;
        }
        // An update cycle that starts after this includes every change so
        // far; another file change makes sure one starts.
        const since = Date.now();
        await this.workspace.writeCookies(
          watchesSharedFolder(this.scenario.config),
        );
        await entry.app.waitForUpdates(since, HMR_UPDATE_TIMEOUT_MS);
        live = await entry.app.observe();
        if (live === fresh) {
          this.note(
            `subject-${index}'s app for target ${entry.target} matches a fresh load (${entry.app.reloads} reloads)`,
          );
          break;
        }
      }
      if (live !== fresh) {
        this.fail({
          property: 'hmr-matches-a-fresh-load',
          signature: 'hmr-matches-a-fresh-load',
          message:
            `subject-${index}'s app for ${bundlePath(this.scenario.targets[entry.target], this.scenario, 'bundle')} ` +
            `(${entry.app.reloads} reloads) renders\n${live}\nbut a freshly loaded app renders\n${fresh}\n` +
            `App log:\n${entry.app.log.slice(-20).join('\n')}`,
          step: stepIndex,
        });
      }
    }
  }

  async runCliProbes(
    stepIndex: number,
    expected: Map<number, Observation>,
  ): Promise<void> {
    for (const probe of this.scenario.cli) {
      const target = this.scenario.targets[probe.target];
      const reference = expected.get(probe.target);
      // The CLI has no lazy bundles, and names sources by absolute path.
      if (
        target == null ||
        reference == null ||
        target.lazy ||
        target.sourcePaths !== 'absolute'
      ) {
        continue;
      }
      // The CLI takes a file, where a bundle URL is resolved like an import,
      // so it is given the file the server's bundle runs, once there is one.
      const entryFile = entryFileOf(
        reference.bundle,
        this.workspace.projectRoot,
      );
      if (entryFile == null) {
        continue;
      }
      const result = await runCli(
        this.workspace.root,
        probe,
        target,
        entryFile,
        this.scenario,
      );
      const difference = compareCli(probe.command, result, reference.bundle);
      if (difference == null) {
        this.note(`\`metro ${probe.command}\` agrees with a fresh server`);
      } else {
        this.fail({
          property: difference.property,
          signature: `${difference.property}:${difference.kind}`,
          message: `${JSON.stringify(probe)}: ${difference.description}`,
          step: stepIndex,
        });
      }
    }
  }

  async finish(): Promise<void> {
    await this.checkBackgroundRequests();
    // Servers are stopped with any apps still connected, as a developer
    // stops theirs; the scenario's steps decide whether apps are connected.
    for (const [index, subject] of this.subjects.entries()) {
      if (subject.isRunning() && !(await subject.stop(STOP_TIMEOUT_MS))) {
        this.fail({
          property: 'shuts-down-when-closed',
          signature: 'shuts-down-when-closed',
          message: `subject-${index} didn't exit within ${STOP_TIMEOUT_MS}ms of its server closing:\n${subject.output().slice(-1500)}`,
          step: this.scenario.steps.length - 1,
        });
      }
      for (const event of subject.events) {
        if (event.kind === 'reporter') {
          this.features.add(`event:${event.event.type}`);
        }
      }
      this.checkProcessEvents(subject, this.scenario.steps.length - 1);
      if (this.scenario.subjects[index].terminal) {
        this.checkTerminal(index);
      }
    }
    const cacheProblem = findInconsistentCacheKey(
      readCacheLog(
        path.join(this.workspace.root, STATE_DIR, 'transform-cache.jsonl'),
      ),
    );
    if (cacheProblem != null) {
      this.fail({
        property: 'cache-keys-identify-outputs',
        signature: 'cache-keys-identify-outputs',
        message: cacheProblem,
        step: this.scenario.steps.length - 1,
      });
    }
  }

  // Whatever happened, nothing the run started outlives it.
  async release(): Promise<void> {
    for (const subject of this.subjects) {
      if (subject.isRunning()) {
        await subject.kill('SIGKILL');
      }
    }
    for (const {app} of this.apps) {
      app.close();
    }
    this.apps.length = 0;
    await unwatch(this.workspace);
    if (this.options.keepWorkspace !== true) {
      await this.workspace.destroy();
    }
  }

  checkTerminal(index: number): void {
    // Only the last configuration's choice is known for sure, and only what
    // the last server started got for sure.
    const expectLogs =
      forwardsClientLogs(this.scenario.config) &&
      !this.scenario.steps.some(
        step =>
          step.type === 'write' && step.path === 'project/metro.config.js',
      );
    const texts = expectLogs
      ? this.logged
          .filter(
            entry =>
              entry.subject === index &&
              entry.generation === this.generations[index],
          )
          .map(entry => entry.text)
      : [];
    for (const difference of checkTerminalOutput(
      this.subjects[index].terminalOutput(),
      texts,
    )) {
      this.fail({
        property: difference.property,
        signature: `${difference.property}:${difference.kind}`,
        message: `subject-${index}: ${difference.description}`,
        step: this.scenario.steps.length - 1,
      });
    }
  }

  async checkBackgroundRequests(): Promise<void> {
    for (const item of this.background.splice(0, this.background.length)) {
      const response = await item.promise;
      const subject = this.subjects[item.subject];
      if (
        response.kind === 'aborted' ||
        this.generations[item.subject] !== item.generation ||
        // A crash, which is reported on its own, ends its requests.
        !subject.isRunning() ||
        subject.events.some(event => event.kind === 'crash')
      ) {
        continue;
      }
      if (response.kind === 'timeout' || response.kind === 'error') {
        this.fail({
          property: 'requests-complete',
          signature: `requests-complete:${response.kind}`,
          message: `${item.description}: ${
            response.kind === 'timeout'
              ? `no response within ${BACKGROUND_REQUEST_TIMEOUT_MS}ms`
              : response.error
          }`,
          step: item.step,
        });
      } else if (item.isBundle) {
        const output = canonicalize(
          response,
          null,
          globalPrefixOf(this.scenario.config),
        );
        if (output.kind === 'malformed') {
          this.fail({
            property: 'responses-are-well-formed',
            signature: `responses-are-well-formed:${normalizeError(output.reason)}`,
            message: `${item.description}: ${output.reason}`,
            step: item.step,
          });
        }
      }
    }
  }

  checkProcessEvents(server: MetroProcess, stepIndex: number): void {
    for (const event of server.events.splice(0, server.events.length)) {
      if (event.kind === 'crash') {
        this.fail({
          property: 'never-crashes',
          signature: `never-crashes:${normalizeError(event.error)}`,
          message: `${server.label} crashed: ${event.error}`,
          step: stepIndex,
        });
      } else if (event.kind === 'unexpected-exit') {
        const how = String(event.signal ?? event.code);
        this.fail({
          property: 'never-crashes',
          signature: `never-crashes:exit-${how}`,
          message: `${server.label} exited unexpectedly (${how}):\n${server.output().slice(-2000)}`,
          step: stepIndex,
        });
      }
    }
  }

  startSubject(index: number): void {
    this.generations[index]++;
    this.startedAt[index] = this.currentStep;
    for (const key of [...this.served.keys()]) {
      if (key.startsWith(`${index}:`)) {
        this.served.delete(key);
      }
    }
    this.subjects[index].start(this.workspace.root, {
      kind: 'subject',
      index,
      options: this.scenario.subjects[index],
    });
  }

  connect(subject: number, target: number): ?ConnectedApp {
    const port = this.subjects[subject]?.port();
    const bundle = this.scenario.targets[target];
    if (port == null || bundle == null || !bundle.dev) {
      return null;
    }
    const app = new HmrApp(
      port,
      bundlePath(bundle, this.scenario, 'bundle'),
      globalPrefixOf(this.scenario.config),
      true,
    );
    void app.load();
    return {subject, target, app, generation: this.generations[subject]};
  }

  /**
   * Writes a new file into each watched root and waits for the subject to
   * serve it, which it does only once its file map holds it.
   */
  async waitForCookies(port: number): Promise<boolean> {
    const cookies = await this.workspace.writeCookies(
      watchesSharedFolder(this.scenario.config),
    );
    const deadline = Date.now() + COOKIE_TIMEOUT_MS;
    for (const urlPath of cookies) {
      for (;;) {
        const response = await request({
          port,
          path: urlPath,
          timeoutMs: COOKIE_TIMEOUT_MS,
        });
        if (response.kind === 'response' && response.status === 200) {
          break;
        }
        if (Date.now() > deadline) {
          return false;
        }
        await delay(25);
      }
    }
    return true;
  }

  note(line: string): void {
    const entry = `[${((Date.now() - this.startTime) / 1000).toFixed(2)}s] ${line}`;
    this.log.push(entry);
    this.options.onLog?.(entry);
  }

  fail(failure: Failure): void {
    this.note(`FAILED ${failure.property}: ${failure.message}`);
    this.features.add(`failure:${failure.signature}`);
    this.failures.push(failure);
  }
}

function pathsChangedBy(step: Step): ReadonlyArray<string> {
  switch (step.type) {
    case 'write':
    case 'remove':
    case 'mkdir':
    case 'symlink':
    case 'touch':
    case 'chmod':
      return [step.path];
    case 'rename':
      return [step.from, step.to];
    default:
      return [];
  }
}

// Files a server reads only when it starts.
function isConfigurationFile(filePath: string): boolean {
  return /(^|\/)(metro\.config\.js|babel\.config\.js|\.babelrc(\.js)?)$/.test(
    filePath,
  );
}

/** Why a server failed to start or to initialize, or null if it didn't. */
async function startupError(server: MetroProcess): Promise<?string> {
  try {
    await withTimeout(server.ready(), READY_TIMEOUT_MS, 'start');
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  return server.initializeError();
}

export function describeStep(step: Step): string {
  switch (step.type) {
    case 'write':
      return `write ${step.path} (${step.method}, ${
        typeof step.content === 'string'
          ? `${step.content.length} chars`
          : `${Buffer.from(step.content.base64, 'base64').length} bytes`
      })`;
    case 'remove':
    case 'mkdir':
    case 'touch':
      return `${step.type} ${step.path}`;
    case 'rename':
      return `rename ${step.from} -> ${step.to}`;
    case 'symlink':
      return `symlink ${step.path} -> ${step.target}`;
    case 'chmod':
      return `chmod ${step.path} ${step.readable ? 'readable' : 'unreadable'}`;
    case 'sleep':
      return `sleep ${step.ms}ms`;
    case 'request':
      return `request ${step.kind} of target ${step.target} from subject-${step.subject}${
        step.abortAfterMs != null
          ? `, abandoned after ${step.abortAfterMs}ms`
          : ''
      }`;
    case 'settle':
      return 'settle and compare with a fresh build';
    case 'kill':
      return `kill subject-${step.subject} (${step.signal})`;
    case 'restart':
      return `restart subject-${step.subject}`;
    case 'connect':
      return `connect an app to subject-${step.subject} for target ${step.target}`;
    case 'disconnect':
      return `close subject-${step.subject}'s apps`;
    case 'log':
      return `log ${step.level} ${JSON.stringify(step.data).slice(0, 120)} to subject-${step.subject}`;
    case 'hot-message':
      return `send ${JSON.stringify(step.message).slice(0, 160)} to subject-${step.subject}'s /hot`;
  }
  return 'unknown step';
}

/** Sends a console message over `/hot`, as an app does, and disconnects. */
function sendLog(
  port: number,
  level: string,
  data: ReadonlyArray<string>,
): Promise<void> {
  return sendHotMessage(
    port,
    JSON.stringify({type: 'log', level, data, mode: 'BRIDGE'}),
  );
}

/** Sends a message over `/hot` and disconnects. */
function sendHotMessage(port: number, message: string): Promise<void> {
  return new Promise(resolve => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/hot`);
    const timer = setTimeout(() => {
      socket.close();
      resolve();
    }, 5000);
    socket.onopen = () => {
      socket.send(message);
      socket.close();
    };
    socket.onclose = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {};
  });
}

async function unwatch(workspace: Workspace): Promise<void> {
  for (const root of [workspace.projectRoot, workspace.sharedRoot]) {
    await new Promise(resolve =>
      execFile('watchman', ['watch-del', root], {timeout: 10_000}, () =>
        resolve(),
      ),
    );
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string,
): Promise<T> {
  let timer;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out waiting to ${what}`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function firstLine(text: string): string {
  return text.split('\n')[0];
}
