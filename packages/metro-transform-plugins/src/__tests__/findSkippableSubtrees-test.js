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

import type {Node} from '@babel/types';

import findSkippableSubtrees from '../utils/findSkippableSubtrees';
import {parseSync} from '@babel/core';
import generate from '@babel/generator';
import {VISITOR_KEYS} from '@babel/types';
import nullthrows from 'nullthrows';

function parse(code: string) {
  return nullthrows(parseSync(code, {babelrc: false, configFile: false}));
}

// Traversal 0 acts on calls to `dep`, and traversal 1 on identifiers named `x`.
function classify(node: Node): number {
  let mask = 0;
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'dep'
  ) {
    mask += 1;
  }
  if (node.type === 'Identifier' && node.name === 'x') {
    mask += 2;
  }
  return mask;
}

// The code of each traversal's skippable subtrees, in source order.
function getSkippableCode(code: string): Array<Array<string>> {
  const {program} = parse(code);
  const skippable = findSkippableSubtrees(program, 2, classify, VISITOR_KEYS);
  const found: Array<Array<string>> = [[], []];
  (function walk(node: Node) {
    for (let i = 0; i < skippable.length; i++) {
      if (skippable[i].has(node)) {
        found[i].push(generate(node, {compact: true}).code);
      }
    }
    for (const key of VISITOR_KEYS[node.type] ?? []) {
      // $FlowFixMe[invalid-computed-prop] Visitor keys index the node's own children.
      const child: unknown = node[key];
      for (const element of Array.isArray(child) ? child : [child]) {
        if (element != null && typeof element.type === 'string') {
          // $FlowFixMe[incompatible-type] An object with a type is a node.
          walk(element);
        }
      }
    }
  })(program);
  return found;
}

test.each([
  // The largest subtree without a node acted on, not the nodes inside it.
  ['dep(); a(b(c));', [['a(b(c));'], ['dep();', 'a(b(c));']]],
  // Every element of a list.
  [
    'function f() { dep(); a(b); c(d); }',
    [['a(b);', 'c(d);'], ['function f(){dep();a(b);c(d);}']],
  ],
  // Arguments are children too.
  ['dep(); a(b(dep()));', [[], ['dep();', 'a(b(dep()));']]],
  // Childless nodes are never included.
  ['; dep(); x;', [['x;'], ['dep();']]],
  // Each traversal has its own subtrees.
  [
    'x; function f() { dep(); a(b); }',
    [['x;', 'a(b);'], ['function f(){dep();a(b);}']],
  ],
  // Every traversal visits the root.
  ['a(b);', [['a(b);'], ['a(b);']]],
])('%s', (code, expected) => {
  expect(getSkippableCode(code)).toEqual(expected);
});

test('rejects more traversals than fit in a mask', () => {
  const {program} = parse('a;');
  expect(() =>
    findSkippableSubtrees(program, 31, () => 0, VISITOR_KEYS),
  ).toThrow('at most 30 traversals');
});
