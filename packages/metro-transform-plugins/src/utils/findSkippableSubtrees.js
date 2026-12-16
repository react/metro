/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

import type {Node} from '@babel/types';

/* eslint-disable no-bitwise */

export type VisitorKeys = {readonly [type: string]: ReadonlyArray<string>};

// Set in a subtree's result when its root has children. The other bits are
// the traversal mask, so at most 30 traversals fit.
const HAS_CHILDREN = 1 << 30;
const MAX_TRAVERSALS = 30;

/**
 * For each of `traversalCount` traversals of `root`, finds the subtrees that
 * the traversal can skip because they contain no node it acts on. `classify`
 * returns a bit mask of the traversals that act on a node, and the result's
 * set `i` holds the root of each largest subtree below `root` without a node
 * in traversal `i`.
 *
 * Only subtrees whose root has children are included, as Babel already passes
 * over a childless node with no visitor before creating a path for it.
 * Nodes inserted into the tree later aren't in any set, so a traversal that
 * skips only the nodes in its set still visits them.
 *
 * Children are found through `visitorKeys`, as Babel's traversal finds them,
 * so pass the VISITOR_KEYS of the Babel that runs the traversals.
 */
export default function findSkippableSubtrees(
  root: Node,
  traversalCount: number,
  classify: (node: Node) => number,
  visitorKeys: VisitorKeys,
): Array<WeakSet<Node>> {
  if (traversalCount > MAX_TRAVERSALS) {
    throw new Error(
      `findSkippableSubtrees supports at most ${MAX_TRAVERSALS} traversals`,
    );
  }
  const skippable: Array<WeakSet<Node>> = [];
  for (let i = 0; i < traversalCount; i++) {
    skippable.push(new WeakSet());
  }
  // The children found so far that have children of their own, and the
  // results of visiting them, shared by every call.
  const children: Array<Node> = [];
  const results: Array<number> = [];

  // Returns the traversals that act on some node of `node`'s subtree, and
  // HAS_CHILDREN if `node` has children. `mask` is the traversals that act on
  // `node` itself.
  function visit(node: Node, mask: number): number {
    const start = children.length;
    let result = mask;
    const keys = visitorKeys[node.type];
    if (keys != null) {
      for (let i = 0; i < keys.length; i++) {
        // $FlowFixMe[invalid-computed-prop] Visitor keys index the node's own children.
        const child: unknown = node[keys[i]];
        if (Array.isArray(child)) {
          for (let j = 0; j < child.length; j++) {
            result |= visitChild(child[j]);
          }
        } else {
          result |= visitChild(child);
        }
      }
    }
    if ((result & ~HAS_CHILDREN) !== 0) {
      for (let i = start; i < children.length; i++) {
        // The traversals that act on this subtree but not on the child's.
        const skips = result & ~results[i];
        for (let bit = 0; bit < traversalCount; bit++) {
          if ((skips >> bit) & 1) {
            skippable[bit].add(children[i]);
          }
        }
      }
    }
    children.length = start;
    results.length = start;
    return result;
  }

  function visitChild(child: unknown): number {
    if (
      child == null ||
      typeof child !== 'object' ||
      typeof child.type !== 'string'
    ) {
      return 0;
    }
    // $FlowFixMe[incompatible-type] An object with a type is a node.
    const node: Node = child;
    const result = visit(node, classify(node));
    if ((result & HAS_CHILDREN) !== 0) {
      children.push(node);
      results.push(result);
    }
    return result | HAS_CHILDREN;
  }

  // Every traversal visits the root.
  visit(root, (1 << traversalCount) - 1);
  return skippable;
}
