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

import type {Response} from '../run/http';
import type {Node as BabelNode} from '@babel/types';

import {parse} from '@babel/parser';
import traverse from '@babel/traverse';

/**
 * A bundle (and its source map) in a form that two servers must agree on.
 *
 * Module ids are opaque and assigned in the order a server first sees each
 * module, so a long-lived server and a fresh one number them differently, and
 * order them differently in the bundle (by id). The canonical form names each
 * module, and each dependency, by its path instead: from the verbose name a
 * development bundle passes to `__d`, or else from the source map, whose
 * sections are documented to line up with the bundle's modules.
 */
export type CanonicalBundle = Readonly<{
  // Everything outside module definitions: the prelude, the module system,
  // polyfills and the statements that run modules, in order.
  scripts: ReadonlyArray<string>,
  // The source files of the scripts, from the source map, if it was
  // requested.
  scriptSources: ReadonlyArray<string>,
  modules: Readonly<{[path: string]: CanonicalModule}>,
}>;

export type CanonicalModule = Readonly<{
  code: string,
  dependencies: ReadonlyArray<?string>,
  // The source map section of the module, and the source file it names, if
  // the map was requested.
  map: ?string,
  source: ?string,
}>;

export type CanonicalOutput =
  | Readonly<{kind: 'bundle', bundle: CanonicalBundle}>
  | Readonly<{kind: 'error', status: number, type: ?string}>
  // A response that breaks the documented formats, or no response at all.
  | Readonly<{kind: 'malformed', reason: string}>;

type IndexMap = {
  sections: Array<{
    offset: {line: number, column: number},
    map: {sources?: Array<string>, ...},
  }>,
  ...
};

export function canonicalize(
  bundleResponse: Response,
  mapResponse: ?Response,
  globalPrefix: string,
): CanonicalOutput {
  if (bundleResponse.kind !== 'response') {
    return {kind: 'malformed', reason: `no response (${bundleResponse.kind})`};
  }
  const {status, body} = bundleResponse;
  if (status !== 200) {
    let type = null;
    try {
      type = JSON.parse(body.toString()).type ?? null;
    } catch {
      return {kind: 'malformed', reason: `${status} response is not JSON`};
    }
    return {kind: 'error', status, type};
  }
  let map: ?IndexMap = null;
  if (mapResponse != null) {
    if (mapResponse.kind !== 'response' || mapResponse.status !== 200) {
      return {
        kind: 'malformed',
        reason: `the bundle built but its source map didn't (${
          mapResponse.kind === 'response'
            ? mapResponse.status
            : mapResponse.kind
        })`,
      };
    }
    try {
      map = JSON.parse(mapResponse.body.toString());
    } catch {
      return {kind: 'malformed', reason: 'the source map is not JSON'};
    }
  }
  try {
    return {
      kind: 'bundle',
      bundle: canonicalizeBundle(body.toString(), map, globalPrefix),
    };
  } catch (error: unknown) {
    return {kind: 'malformed', reason: messageOf(error)};
  }
}

function canonicalizeBundle(
  code: string,
  map: ?IndexMap,
  globalPrefix: string,
): CanonicalBundle {
  let ast;
  try {
    ast = parse(code, {sourceType: 'script', errorRecovery: false});
  } catch (error: unknown) {
    throw new Error(`the bundle is not valid JavaScript: ${messageOf(error)}`);
  }

  const sectionsByLine = new Map<number, {sources?: Array<string>, ...}>();
  for (const section of map?.sections ?? []) {
    sectionsByLine.set(section.offset.line, section.map);
  }

  const define = globalPrefix + '__d';
  const run = globalPrefix + '__r';
  const definitions = [];
  const others = [];
  for (const statement of ast.program.body) {
    const expression =
      statement.type === 'ExpressionStatement' ? statement.expression : null;
    if (
      expression?.type === 'CallExpression' &&
      expression.callee.type === 'Identifier' &&
      expression.callee.name === define
    ) {
      definitions.push(expression);
    } else {
      others.push(statement);
    }
  }

  const pathsById = new Map<number, string>();
  const modules: {[key: string]: CanonicalModule} = {};
  const pending = [];
  for (const call of definitions) {
    const [factory, idNode, dependencyMap, nameNode] = call.arguments;
    if (idNode?.type !== 'NumericLiteral' || factory == null) {
      throw new Error('a __d call has no factory or numeric id');
    }
    const section = sectionsByLine.get(lineOf(call) - 1);
    const modulePath =
      nameNode?.type === 'StringLiteral'
        ? nameNode.value
        : (section?.sources?.[0] ?? `#${idNode.value}`);
    if (pathsById.has(idNode.value)) {
      throw new Error(`module id ${idNode.value} is defined twice`);
    }
    pathsById.set(idNode.value, modulePath);
    pending.push({modulePath, factory, dependencyMap, section});
  }

  for (const {modulePath, factory, dependencyMap, section} of pending) {
    if (modules[modulePath] != null) {
      throw new Error(`${modulePath} is defined twice`);
    }
    modules[modulePath] = {
      code: code.slice(...rangeOf(factory)),
      dependencies: dependencyIds(dependencyMap).map(id =>
        id == null ? null : (pathsById.get(id) ?? '?'),
      ),
      map:
        section == null
          ? null
          : JSON.stringify({...section, sources: undefined}),
      source: section?.sources?.[0] ?? null,
    };
  }

  const scripts = others.map(statement => {
    // Name the modules that run statements run.
    const [statementStart, statementEnd] = rangeOf(statement);
    const replacements: Array<[number, number, string]> = [];
    traverse.cheap(statement, node => {
      if (
        node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === run
      ) {
        const [first] = node.arguments;
        if (first?.type === 'NumericLiteral') {
          const [start, end] = rangeOf(first);
          replacements.push([
            start,
            end,
            JSON.stringify(pathsById.get(first.value) ?? '?'),
          ]);
        }
      }
    });
    let text = code.slice(statementStart, statementEnd);
    for (const [start, end, replacement] of replacements.sort(
      (a, b) => b[0] - a[0],
    )) {
      text =
        text.slice(0, start - statementStart) +
        replacement +
        text.slice(end - statementStart);
    }
    return text;
  });

  const scriptSources = [];
  for (const statement of others) {
    const source = sectionsByLine.get(lineOf(statement) - 1)?.sources?.[0];
    if (source != null && source !== '__prelude__') {
      scriptSources.push(source);
    }
  }

  // The URL comments at the end name the server's port.
  scripts.push(
    code
      .slice(rangeOf(ast.program)[1])
      .replace(/https?:\/\/(127\.0\.0\.1|localhost):\d+/g, '<origin>')
      .trim(),
  );

  return {scripts, scriptSources, modules};
}

function lineOf(node: {
  readonly loc: ?{readonly start: {readonly line: number, ...}, ...},
  ...
}): number {
  if (node.loc == null) {
    throw new Error('the parser gave a node no location');
  }
  return node.loc.start.line;
}

function rangeOf(node: {
  readonly start: ?number,
  readonly end: ?number,
  ...
}): [number, number] {
  const {start, end} = node;
  if (start == null || end == null) {
    throw new Error('the parser gave a node no range');
  }
  return [start, end];
}

function dependencyIds(node: ?BabelNode): Array<?number> {
  if (node == null || node.type === 'NullLiteral') {
    return [];
  }
  if (node.type === 'ArrayExpression') {
    return (node.elements ?? []).map(element =>
      element?.type === 'NumericLiteral' ? element.value : null,
    );
  }
  if (node.type === 'ObjectExpression') {
    // {0: id, 1: id, paths: {...}} when some dependencies are lazy.
    const entries: Array<[number, ?number]> = [];
    for (const property of node.properties) {
      if (
        property.type === 'ObjectProperty' &&
        property.key.type === 'NumericLiteral'
      ) {
        entries.push([
          property.key.value,
          property.value.type === 'NumericLiteral'
            ? property.value.value
            : null,
        ]);
      }
    }
    return entries.sort((a, b) => a[0] - b[0]).map(([, id]) => id);
  }
  throw new Error(`unexpected dependency map: ${node.type}`);
}

/**
 * Describes how two canonical outputs differ, or returns null if they don't.
 * `actual` is the subject's, `expected` the fresh build's.
 */
export function compareOutputs(
  actual: CanonicalOutput,
  expected: CanonicalOutput,
): ?string {
  if (actual.kind !== expected.kind) {
    return `the subject's output is ${describeOutput(actual)}, but a fresh build's is ${describeOutput(expected)}`;
  }
  if (actual.kind === 'malformed' || expected.kind === 'malformed') {
    return null;
  }
  if (actual.kind === 'error' && expected.kind === 'error') {
    // Which error a failed build reports depends on which module fails
    // first, which isn't deterministic when several do.
    return actual.status === expected.status
      ? null
      : `the subject fails with ${describeOutput(actual)}, but a fresh build with ${describeOutput(expected)}`;
  }
  if (actual.kind !== 'bundle' || expected.kind !== 'bundle') {
    return null;
  }
  const differences = [];
  const a = actual.bundle;
  const e = expected.bundle;
  for (const modulePath of Object.keys(e.modules)) {
    if (a.modules[modulePath] == null) {
      differences.push(`${modulePath} is missing`);
    }
  }
  for (const modulePath of Object.keys(a.modules)) {
    const actualModule = a.modules[modulePath];
    const expectedModule = e.modules[modulePath];
    if (expectedModule == null) {
      differences.push(`${modulePath} shouldn't be in the bundle`);
    } else if (actualModule.code !== expectedModule.code) {
      differences.push(
        `${modulePath} has stale code: ${firstDifference(actualModule.code, expectedModule.code)}`,
      );
    } else if (
      JSON.stringify(actualModule.dependencies) !==
      JSON.stringify(expectedModule.dependencies)
    ) {
      differences.push(
        `${modulePath} has dependencies ${JSON.stringify(actualModule.dependencies)}, expected ${JSON.stringify(expectedModule.dependencies)}`,
      );
    } else if (actualModule.map !== expectedModule.map) {
      differences.push(
        `${modulePath} has a different source map: ${firstDifference(actualModule.map ?? '', expectedModule.map ?? '')}`,
      );
    }
  }
  if (JSON.stringify(a.scripts) !== JSON.stringify(e.scripts)) {
    const index = a.scripts.findIndex((script, i) => script !== e.scripts[i]);
    differences.push(
      `scripts differ at ${index}: ${firstDifference(a.scripts[index] ?? '', e.scripts[index] ?? '')}`,
    );
  }
  return differences.length === 0 ? null : differences.join('\n');
}

function describeOutput(output: CanonicalOutput): string {
  switch (output.kind) {
    case 'bundle':
      return `a bundle of ${Object.keys(output.bundle.modules).length} modules`;
    case 'error':
      return `${output.status} ${output.type ?? 'error'}`;
    case 'malformed':
      return `malformed (${output.reason})`;
  }
  return 'unknown';
}

function firstDifference(actual: string, expected: string): string {
  let i = 0;
  while (
    i < actual.length &&
    i < expected.length &&
    actual[i] === expected[i]
  ) {
    i++;
  }
  const excerpt = (text: string) =>
    JSON.stringify(text.slice(Math.max(0, i - 40), i + 60));
  return `got ${excerpt(actual)}, expected ${excerpt(expected)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
