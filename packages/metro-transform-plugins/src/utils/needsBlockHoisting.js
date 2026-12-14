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

// Babel's starting bound for priorities.
const MAX_PRIORITY = 2 ** 30 - 1;

/**
 * Whether Babel's internal blockHoist plugin, which every Babel pass runs in
 * the same traversal as its plugins, can reorder this node's statements. This
 * mirrors that plugin (@babel/core/lib/transformation/block-hoist-plugin.js),
 * which sorts the body of a block, or the consequent of a switch case, when a
 * statement's `_blockHoist` priority is higher than that of the statement
 * immediately before it. `blockTypes` are the types of the `Block` alias.
 */
export default function needsBlockHoisting(
  node: Node,
  blockTypes: ReadonlySet<string>,
): boolean {
  const statements: unknown =
    node.type === 'SwitchCase'
      ? node.consequent
      : blockTypes.has(node.type)
        ? // $FlowFixMe[prop-missing] Blocks have a body.
          node.body
        : null;
  if (!Array.isArray(statements)) {
    return false;
  }
  let max = MAX_PRIORITY;
  for (let i = 0; i < statements.length; i++) {
    // $FlowFixMe[incompatible-use] Statements may carry `_blockHoist`.
    const hoist = statements[i]?._blockHoist;
    const priority = hoist == null ? 1 : hoist === true ? 2 : hoist;
    if (priority > max) {
      return true;
    }
    max = priority;
  }
  return false;
}
