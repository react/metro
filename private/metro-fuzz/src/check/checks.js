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

import type {CliResult, Observation, Probed} from '../run/probes';
import type {CacheLogEntry} from '../run/RecordingStore';
import type {CanonicalBundle, CanonicalOutput} from './canonicalBundle';

import {compareOutputs} from './canonicalBundle';

/**
 * Pure checks: each compares what was observed with what was expected and
 * describes the difference, or returns null. The runner turns differences
 * into failures.
 */

export type Difference = Readonly<{
  property: string,
  // How it differs, coarsely, for the failure's signature.
  kind: string,
  description: string,
}>;

/**
 * Compares everything a subject served for one bundle with what a fresh
 * server served for it.
 */
export function compareObservations(
  actual: Observation,
  expected: Observation,
): Array<Difference> {
  const differences: Array<Difference> = [];
  const bundle = compareOutputs(actual.bundle, expected.bundle);
  if (bundle != null) {
    differences.push({
      property: 'settled-output-matches-a-fresh-build',
      kind: classifyDifference(bundle),
      description: bundle,
    });
  }
  const assets = compareProbed(actual.assets, expected.assets);
  if (assets != null) {
    differences.push({
      property: 'settled-output-matches-a-fresh-build',
      kind: 'assets',
      description: `the bundle's .assets differ: ${assets}`,
    });
  }
  const symbolicated = compareProbed(
    actual.symbolicated,
    expected.symbolicated,
  );
  if (symbolicated != null) {
    differences.push({
      property: 'settled-output-matches-a-fresh-build',
      kind: 'symbolication',
      description: `/symbolicate maps the same code to different places: ${symbolicated}`,
    });
  }
  return differences;
}

/**
 * A server serves the same bundle whether or not the client accepts a
 * multipart response with progress.
 */
export function checkMultipart(observation: Observation): ?Difference {
  const {plain, multipart} = observation;
  if (plain.status === multipart.status && plain.sha1 === multipart.sha1) {
    return null;
  }
  return {
    property: 'interfaces-agree',
    kind: 'multipart',
    description: `a plain request gets ${JSON.stringify(plain)}, but a multipart one gets ${JSON.stringify(multipart)}`,
  };
}

function compareProbed(actual: ?Probed, expected: ?Probed): ?string {
  if (actual == null || expected == null) {
    return null;
  }
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  return a === e ? null : `got ${truncate(a)}, expected ${truncate(e)}`;
}

export function classifyDifference(description: string): string {
  if (/fresh build's is|fresh build with/.test(description)) {
    return 'outcome';
  }
  if (/is missing/.test(description)) {
    return 'missing-module';
  }
  if (/shouldn't be in the bundle/.test(description)) {
    return 'extra-module';
  }
  if (/stale code/.test(description)) {
    return 'stale-code';
  }
  if (/has dependencies/.test(description)) {
    return 'dependencies';
  }
  if (/source map/.test(description)) {
    return 'source-map';
  }
  return 'scripts';
}

/**
 * A server may answer a request carrying the `Last-Modified` date it sent
 * before with 304 Not Modified only if the bundle is unchanged since.
 */
export function checkNotModified(
  status: number,
  previous: CanonicalOutput,
  current: CanonicalOutput,
): ?Difference {
  if (status !== 304 || compareOutputs(previous, current) == null) {
    return null;
  }
  return {
    property: 'not-modified-only-when-unchanged',
    kind: 'stale-304',
    description: `the server answered 304 Not Modified, but the bundle changed: ${String(
      compareOutputs(previous, current),
    )}`,
  };
}

/**
 * The CLI is documented to build the same bundle as `runBuild` and the
 * server, and `get-dependencies` to list the files the bundle includes.
 */
export function compareCli(
  command: 'build' | 'get-dependencies',
  result: CliResult,
  expected: CanonicalOutput,
): ?Difference {
  if (expected.kind !== 'bundle') {
    return result.kind === 'failed' || expected.kind === 'malformed'
      ? null
      : {
          property: 'interfaces-agree',
          kind: `cli-${command}:outcome`,
          description: `\`metro ${command}\` succeeds, but a fresh server fails to build the bundle`,
        };
  }
  if (result.kind === 'failed') {
    return {
      property: 'interfaces-agree',
      kind: `cli-${command}:outcome`,
      description: `\`metro ${command}\` fails, but a fresh server builds the bundle:\n${result.output}`,
    };
  }
  if (result.kind === 'bundle') {
    const difference =
      result.output.kind === 'bundle'
        ? compareBundlesIgnoringUrls(result.output.bundle, expected.bundle)
        : compareOutputs(result.output, expected);
    return difference == null
      ? null
      : {
          property: 'interfaces-agree',
          kind: `cli-build:${classifyDifference(difference)}`,
          description: `\`metro build\` output differs from a fresh server's bundle:\n${difference}`,
        };
  }
  const bundled = new Set<string>(expected.bundle.scriptSources);
  for (const module of Object.values(expected.bundle.modules)) {
    if (module.source != null) {
      bundled.add(module.source);
    }
  }
  const listed = new Set(result.files);
  const missing = [...bundled].filter(file => !listed.has(file));
  const extra = result.files.filter(
    file => !bundled.has(file) && !isAssetVariantOf(file, bundled),
  );
  if (missing.length === 0 && extra.length === 0) {
    return null;
  }
  return {
    property: 'interfaces-agree',
    kind: `cli-get-dependencies:${missing.length > 0 ? 'missing' : 'extra'}`,
    description:
      "`metro get-dependencies` doesn't list the bundle's files. " +
      `Missing: ${JSON.stringify(missing)}. Not in the bundle: ${JSON.stringify(extra)}`,
  };
}

// Whether `file` is another resolution (scale or platform) of an asset that
// is in the bundle. Source files have no such variants.
function isAssetVariantOf(file: string, bundled: ReadonlySet<string>): boolean {
  if (/\.(c|m)?jsx?$|\.tsx?$|\.json$/i.test(file)) {
    return false;
  }
  const stem = (filePath: string) =>
    filePath.replace(
      /(@\d+(\.\d+)?x)?(\.(ios|android|web|native|windows))?(\.[^./]+)$/,
      '$5',
    );
  const variantStem = stem(file);
  return [...bundled].some(source => stem(source) === variantStem);
}

function compareBundlesIgnoringUrls(
  actual: CanonicalBundle,
  expected: CanonicalBundle,
): ?string {
  const withoutUrls = (bundle: CanonicalBundle) => ({
    ...bundle,
    // The last script is the URL comments, which only the server writes.
    scripts: bundle.scripts.slice(0, -1),
    modules: Object.fromEntries(
      Object.entries(bundle.modules).map(([name, module]) => [
        name,
        {...module, map: null, source: null},
      ]),
    ),
  });
  return compareOutputs(
    {kind: 'bundle', bundle: withoutUrls(actual)},
    {kind: 'bundle', bundle: withoutUrls(expected)},
  );
}

/**
 * Metro's terminal output, when it isn't a terminal, is plain, complete lines:
 * text from apps or files can't move the cursor, erase output or otherwise
 * control a terminal. Each message an app logged, if printable, appears.
 */
export function checkTerminalOutput(
  output: string,
  loggedTexts: ReadonlyArray<string>,
): Array<Difference> {
  const differences: Array<Difference> = [];
  // eslint-disable-next-line no-control-regex
  const control = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  const match = control.exec(output);
  if (match != null) {
    differences.push({
      property: 'terminal-output-stays-neat',
      kind: 'control-characters',
      description: `the terminal output has ${JSON.stringify(match[0])} in it: ${JSON.stringify(
        output.slice(Math.max(0, match.index - 80), match.index + 80),
      )}`,
    });
  }
  if (output !== '' && !output.endsWith('\n')) {
    differences.push({
      property: 'terminal-output-stays-neat',
      kind: 'incomplete-line',
      description: `the terminal output ends in the middle of a line: ${JSON.stringify(
        output.slice(-160),
      )}`,
    });
  }
  const missing = loggedTexts
    // As UTF-8 carries it: lone surrogates become U+FFFD.
    .map(text => Buffer.from(text).toString())
    .filter(
      text =>
        !control.test(text) &&
        !text.includes('%') &&
        !output.includes(text.trimEnd()),
    );
  if (missing.length > 0) {
    differences.push({
      property: 'terminal-output-stays-neat',
      kind: 'missing-log',
      description: `logged text doesn't appear in the terminal output: ${JSON.stringify(
        missing.map(text => text.slice(0, 200)),
      )}`,
    });
  }
  return differences;
}

/**
 * A transform cache key stands for one transform result; returns the first
 * key logged with two different values.
 */
export function findInconsistentCacheKey(
  entries: ReadonlyArray<CacheLogEntry>,
): ?string {
  const values = new Map<string, Map<string, string>>();
  for (const entry of entries) {
    const byValue = values.get(entry.key) ?? new Map();
    byValue.set(entry.value, `${entry.server} (${entry.event})`);
    values.set(entry.key, byValue);
    if (byValue.size > 1) {
      return `transform cache key ${entry.key.slice(0, 16)}… has ${byValue.size} different values, from ${[
        ...byValue.values(),
      ].join(', ')}`;
    }
  }
  return null;
}

export function normalizeError(error: string): string {
  return error
    .split('\n')[0]
    .replace(/'\/[^']*'/g, "'<path>'")
    .replace(/\/[^\s'"]+/g, '<path>')
    .replace(/\d+/g, 'N')
    .slice(0, 120);
}

function truncate(text: string): string {
  return text.length > 600 ? text.slice(0, 600) + '…' : text;
}
