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
import type {BundleTarget, CliProbe, Scenario} from '../scenario/types';
import type {Response} from './http';

import {canonicalize} from '../check/canonicalBundle';
import {globalPrefixOf, servesFromParentDirectory} from '../scenario/config';
import {request} from './http';
import {metroEnvironment} from './metroConfig';
import {execFile} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REQUEST_TIMEOUT_MS = 60_000;
const CLI_TIMEOUT_MS = 120_000;

/**
 * Everything a settled server is asked about one bundle, in forms that two
 * servers must agree on. Several interfaces that serve the same bundle are
 * documented to agree with each other, so each is a probe of its own.
 */
export type Observation = {
  bundle: CanonicalOutput,
  // The status and a hash of the body of the plain bundle response, and of
  // the final part of the same bundle requested as a multipart response with
  // progress, which must be the same.
  plain: ResponseDigest,
  multipart: ResponseDigest,
  // The `.assets` endpoint's list of the bundle's assets.
  assets: ?Probed,
  // `/symbolicate` of a position in each module's code, by module.
  symbolicated: ?Probed,
  // Raw response details used by checks that look at one server's history.
  lastModified: ?string,
};

export type ResponseDigest = Readonly<{status: number | string, sha1: ?string}>;

/** A JSON value, or how the request failed. */
export type Probed =
  | Readonly<{kind: 'value', value: unknown}>
  | Readonly<{kind: 'error', status: number}>
  | Readonly<{kind: 'malformed', reason: string}>;

export async function observe(
  port: number,
  target: BundleTarget,
  scenario: Scenario,
): Promise<Observation> {
  const bundleResponse = await request({
    port,
    path: bundlePath(target, scenario, 'bundle'),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  const built =
    bundleResponse.kind === 'response' && bundleResponse.status === 200;
  const mapResponse = built
    ? await request({
        port,
        path: bundlePath(target, scenario, 'map'),
        timeoutMs: REQUEST_TIMEOUT_MS,
      })
    : null;
  const bundle = canonicalize(
    bundleResponse,
    mapResponse,
    globalPrefixOf(scenario.config),
  );
  return {
    bundle,
    plain:
      bundleResponse.kind === 'response'
        ? digest(bundleResponse.status, bundleResponse.body)
        : {status: bundleResponse.kind, sha1: null},
    multipart: await fetchMultipartBundle(port, target, scenario),
    assets: built ? await fetchAssets(port, target, scenario) : null,
    symbolicated:
      built && bundleResponse.kind === 'response' && bundle.kind === 'bundle'
        ? await symbolicateModules(
            port,
            target,
            scenario,
            bundleResponse.body.toString(),
          )
        : null,
    lastModified:
      bundleResponse.kind === 'response'
        ? String(bundleResponse.headers['last-modified'] ?? '')
        : null,
  };
}

async function fetchMultipartBundle(
  port: number,
  target: BundleTarget,
  scenario: Scenario,
): Promise<ResponseDigest> {
  const response = await request({
    port,
    path: bundlePath(target, scenario, 'bundle'),
    headers: {Accept: 'multipart/mixed'},
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (response.kind !== 'response') {
    return {status: response.kind, sha1: null};
  }
  if (
    !String(response.headers['content-type'] ?? '').startsWith(
      'multipart/mixed',
    )
  ) {
    // A request that fails before the build starts gets a plain response.
    return digest(response.status, response.body);
  }
  const last = lastMultipartPart(response);
  if (last == null) {
    return {status: 'no final part', sha1: null};
  }
  return digest(Number(last.headers['x-http-status'] ?? 200), last.body);
}

function digest(status: number, body: Buffer): ResponseDigest {
  return {
    status,
    sha1:
      status === 200
        ? crypto.createHash('sha1').update(body).digest('hex')
        : null,
  };
}

/** The final part of a `multipart/mixed` response, which holds the bundle. */
function lastMultipartPart(
  response: Readonly<{
    headers: {[key: string]: string | Array<string> | void},
    body: Buffer,
    ...
  }>,
): ?{headers: {[key: string]: string}, body: Buffer} {
  const contentType = String(response.headers['content-type'] ?? '');
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1];
  if (boundary == null) {
    return null;
  }
  const text = response.body.toString('latin1');
  const end = text.lastIndexOf(`\r\n--${boundary}--`);
  const start = text.lastIndexOf(`\r\n--${boundary}\r\n`, end);
  if (start < 0 || end < 0) {
    return null;
  }
  const part = text.slice(start + `\r\n--${boundary}\r\n`.length, end);
  const split = part.indexOf('\r\n\r\n');
  const headers: {[key: string]: string} = {};
  for (const line of (split < 0 ? part : part.slice(0, split)).split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line
        .slice(colon + 1)
        .trim();
    }
  }
  return {
    headers,
    body: Buffer.from(split < 0 ? '' : part.slice(split + 4), 'latin1'),
  };
}

async function fetchAssets(
  port: number,
  target: BundleTarget,
  scenario: Scenario,
): Promise<Probed> {
  const response = await request({
    port,
    path: bundlePath(target, scenario, 'assets'),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  return parseJson(response, value =>
    Array.isArray(value)
      ? [...value].sort((a, b) =>
          JSON.stringify(a) < JSON.stringify(b) ? -1 : 1,
        )
      : value,
  );
}

/**
 * Symbolicates the token string of each generated module, as it appears in
 * this server's bundle. Servers order modules differently, so the positions
 * differ, but each must map back to the same place in the same source file.
 */
async function symbolicateModules(
  port: number,
  target: BundleTarget,
  scenario: Scenario,
  code: string,
): Promise<Probed> {
  const define = `${globalPrefixOf(scenario.config)}__d(`;
  const lines = code.split('\n');
  const frames = [];
  const fileUrl = `http://127.0.0.1:${port}${bundlePath(target, scenario, 'bundle')}`;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith(define)) {
      continue;
    }
    for (let j = i + 1; j < lines.length && !lines[j].startsWith(define); j++) {
      const column = lines[j].search(/["']t[0-9a-f]{4}["']/);
      if (column >= 0) {
        frames.push({
          file: fileUrl,
          lineNumber: j + 1,
          column,
          methodName: 'f',
        });
        break;
      }
    }
  }
  if (frames.length === 0) {
    return {kind: 'value', value: []};
  }
  const response = await request({
    port,
    path: '/symbolicate',
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({stack: frames}),
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  return parseJson(response, value => {
    const stack = isJsonObject(value) ? value.stack : null;
    if (!Array.isArray(stack) || stack.length !== frames.length) {
      return {unexpected: value};
    }
    // Sorted, because servers order modules differently.
    return stack
      .map(frame =>
        isJsonObject(frame)
          ? JSON.stringify({
              file: String(frame.file).replace(
                /https?:\/\/127\.0\.0\.1:\d+/g,
                '<origin>',
              ),
              lineNumber: frame.lineNumber,
              column: frame.column,
            })
          : JSON.stringify(frame),
      )
      .sort();
  });
}

type JsonValue =
  | null
  | string
  | number
  | boolean
  | ReadonlyArray<JsonValue>
  | {readonly [key: string]: JsonValue};

function isJsonObject(
  value: JsonValue,
): value is {readonly [key: string]: JsonValue} {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(
  response: Response,
  normalize: (value: JsonValue) => unknown,
): Probed {
  if (response.kind !== 'response') {
    return {kind: 'malformed', reason: `no response (${response.kind})`};
  }
  if (response.status !== 200) {
    return {kind: 'error', status: response.status};
  }
  try {
    const value: JsonValue = JSON.parse(response.body.toString());
    return {kind: 'value', value: normalize(value)};
  } catch {
    return {kind: 'malformed', reason: 'the response is not JSON'};
  }
}

/** The URL path of a bundle, its source map or its assets. */
export function bundlePath(
  target: BundleTarget,
  scenario: Scenario,
  kind: 'bundle' | 'map' | 'assets',
): string {
  const entry = servesFromParentDirectory(scenario.config)
    ? 'project/' + target.entry
    : target.entry;
  const pathname =
    '/' +
    entry
      .replace(/\.[^./]*$/, '')
      .split('/')
      .map(segment => encodeURIComponent(segment))
      .join('/') +
    '.' +
    kind;
  const params = new URLSearchParams();
  if (target.platform != null) {
    params.set('platform', target.platform);
  }
  params.set('dev', String(target.dev));
  params.set('minify', String(target.minify));
  if (target.lazy) {
    params.set('lazy', 'true');
  }
  if (target.excludeSource) {
    params.set('excludeSource', 'true');
  }
  if (target.sourcePaths !== 'absolute') {
    params.set('sourcePaths', target.sourcePaths);
  }
  return `${pathname}?${params.toString()}`;
}

export type CliResult =
  | Readonly<{kind: 'bundle', output: CanonicalOutput}>
  | Readonly<{kind: 'dependencies', files: ReadonlyArray<string>}>
  | Readonly<{kind: 'failed', output: string}>;

/**
 * Runs a `metro` CLI command against the project as it is, with the project's
 * configuration and a temporary directory of its own for the default caches.
 */
export async function runCli(
  workspaceRoot: string,
  probe: CliProbe,
  target: BundleTarget,
  // The entry file, as an absolute path.
  entryFile: string,
  scenario: Scenario,
): Promise<CliResult> {
  const projectRoot = path.join(workspaceRoot, 'project');
  const tmp = fs.mkdtempSync(path.join(workspaceRoot, '.fuzz-state', 'cli-'));
  const out = path.join(tmp, 'out');
  const args = [require.resolve('metro/private/cli')];
  if (probe.command === 'build') {
    // Entry files are resolved against the server root, like bundle URLs.
    const serverRoot = servesFromParentDirectory(scenario.config)
      ? workspaceRoot
      : projectRoot;
    args.push(
      'build',
      path.relative(serverRoot, entryFile),
      '--out',
      out + '.js',
      '--source-map',
      '--config',
      path.join(projectRoot, 'metro.config.js'),
    );
  } else {
    args.push('get-dependencies', entryFile, '--output', out);
  }
  if (target.platform != null) {
    args.push('--platform', target.platform);
  }
  args.push('--dev', String(target.dev));
  if (probe.command === 'build') {
    args.push('--minify', String(target.minify));
  }
  if (probe.maxWorkers != null) {
    args.push('--max-workers', String(probe.maxWorkers));
  }
  if (probe.resetCache && probe.command === 'build') {
    args.push('--reset-cache');
  }
  const result = await new Promise<{code: ?number, output: string}>(resolve =>
    execFile(
      process.execPath,
      args,
      {
        cwd: projectRoot,
        env: {...process.env, ...metroEnvironment(), TMPDIR: tmp},
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) =>
        resolve({
          code:
            error == null ? 0 : typeof error.code === 'number' ? error.code : 1,
          output: `${String(stdout)}\n${String(stderr)}`,
        }),
    ),
  );
  try {
    if (result.code !== 0) {
      return {kind: 'failed', output: result.output.slice(-4000)};
    }
    if (probe.command === 'build') {
      const asResponse = (body: Buffer) => ({
        kind: 'response' as const,
        status: 200,
        headers: {},
        body,
      });
      return {
        kind: 'bundle',
        output: canonicalize(
          asResponse(fs.readFileSync(out + '.js')),
          asResponse(fs.readFileSync(out + '.map')),
          globalPrefixOf(scenario.config),
        ),
      };
    }
    return {
      kind: 'dependencies',
      files: fs
        .readFileSync(out, 'utf8')
        .split('\n')
        .filter(line => line !== '')
        .sort(),
    };
  } catch (error: unknown) {
    return {
      kind: 'failed',
      output: `${error instanceof Error ? error.message : String(error)}\n${result.output.slice(-4000)}`,
    };
  }
}

/**
 * The entry file a bundle runs, as an absolute path: the module of its last
 * run statement, which source maps name by path.
 */
export function entryFileOf(
  output: CanonicalOutput,
  projectRoot: string,
): ?string {
  if (output.kind !== 'bundle') {
    return null;
  }
  const {scripts, modules} = output.bundle;
  for (let i = scripts.length - 1; i >= 0; i--) {
    const match = /__r\(("(?:[^"\\]|\\.)*")\)/.exec(scripts[i]);
    if (match != null) {
      const name: unknown = JSON.parse(match[1]);
      const source = typeof name === 'string' ? modules[name]?.source : null;
      if (source == null) {
        return null;
      }
      // With `sourcePaths=url-server`, sources are URLs on the server.
      const projectUrl = '/[metro-project]/';
      if (source.startsWith(projectUrl)) {
        return path.join(
          projectRoot,
          decodeURIComponent(source.slice(projectUrl.length)),
        );
      }
      return path.isAbsolute(source) ? source : null;
    }
  }
  return null;
}
