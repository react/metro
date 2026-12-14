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

import type {Binding, NodePath, Scope, Visitor} from '@babel/traverse';
import type {
  Identifier,
  JSXIdentifier,
  JSXMemberExpression,
  JSXNamespacedName,
  Node,
  ObjectProperty,
  Program,
} from '@babel/types';

import findSkippableSubtrees from './utils/findSkippableSubtrees';
import traverse from '@babel/traverse';
import * as t from '@babel/types';
import nullthrows from 'nullthrows';

export type Options = {
  reservedNames: ReadonlyArray<string>,
};

export default function normalizePseudoglobals(
  ast: Node,
  options?: Options,
): ReadonlyArray<string> {
  const reservedNames = new Set<
    | void
    | string
    | Identifier
    | JSXIdentifier
    | JSXMemberExpression
    | JSXNamespacedName,
  >(options?.reservedNames ?? []);
  const renamedParamNames = [];
  traverse(ast, {
    Program(path: NodePath<Program>): void {
      const params = path.get('body.0.expression.arguments.0.params');
      const body = path.get('body.0.expression.arguments.0.body');

      if (!body || Array.isArray(body) || !Array.isArray(params)) {
        path.stop();
        return;
      }

      // $FlowFixMe[incompatible-type]
      const pseudoglobals: Array<string> = params
        .map(path => path.node.name)
        // $FlowFixMe[incompatible-type] Flow error uncovered by typing Babel more strictly
        .filter(name => !reservedNames.has(name));

      const skippable = findRenameSkippableSubtrees(
        body.scope.block,
        pseudoglobals,
      );
      const usedShortNames = new Set<string>();
      const namePairs: Array<[string, string]> = pseudoglobals.map(fullName => [
        fullName,
        getShortName(fullName, usedShortNames),
      ]);

      for (const [fullName, shortName] of namePairs) {
        if (reservedNames.has(shortName)) {
          throw new ReferenceError(
            'Could not reserve the identifier ' +
              shortName +
              ' because it is the short name for ' +
              fullName,
          );
        }
        renamedParamNames.push(
          rename(fullName, shortName, body.scope, skippable.get(fullName)),
        );
      }

      path.stop();
    },
  });

  return renamedParamNames;
}

function getShortName(fullName: string, usedNames: Set<string>): string {
  // Try finding letters that are semantically relatable to the name
  // of the variable given. For instance, in XMLHttpRequest, it will
  // first match "X", then "H", then "R".
  const regexp = /^[^A-Za-z]*([A-Za-z])|([A-Z])[a-z]|([A-Z])[A-Z]+$/g;
  let match;

  while ((match = regexp.exec(fullName))) {
    const name = (match[1] || match[2] || match[3] || '').toLowerCase();

    if (!name) {
      throw new ReferenceError(
        'Could not identify any valid name for ' + fullName,
      );
    }

    if (!usedNames.has(name)) {
      usedNames.add(name);
      return name;
    }
  }

  throw new ReferenceError(
    `Unable to determine short name for ${fullName}. The variables are not unique: ${Array.from(
      usedNames,
    ).join(', ')}`,
  );
}

function rename(
  fullName: string,
  shortName: string,
  scope: Scope,
  skippable: ?WeakSet<Node>,
): string {
  let unusedName = shortName;

  // `generateUid` generates a name of the form name_ even if there was no conflict which we don't want.
  // Check if the desired name was never used and in that case proceed and only use `generateUid` if there's a
  // name clash.
  if (
    scope.hasLabel(shortName) ||
    scope.hasBinding(shortName) ||
    scope.hasGlobal(shortName) ||
    scope.hasReference(shortName)
  ) {
    unusedName = scope.generateUid(shortName);

    const programScope = scope.getProgramParent();
    nullthrows(programScope.references)[shortName] = true;
    nullthrows(programScope.uids)[shortName] = true;
  }

  renameParam(scope, fullName, unusedName, skippable);

  return unusedName;
}

type RenameState = {
  binding: Binding,
  oldName: string,
  newName: string,
};

/**
 * Does what `scope.rename(oldName, newName)` does when `oldName` is bound to
 * a parameter of a function expression, without visiting the subtrees in
 * `skippable`. The renamer changes only identifiers named `oldName`, and
 * shorthand properties bound to the binding, so it changes nothing in a
 * subtree with no identifier named `oldName`.
 */
function renameParam(
  scope: Scope,
  oldName: string,
  newName: string,
  skippable: ?WeakSet<Node>,
): void {
  const binding = scope.getBinding(oldName);
  if (binding == null) {
    return;
  }
  const block = binding.scope.block;
  if (
    skippable == null ||
    binding.kind !== 'param' ||
    (block.type !== 'FunctionExpression' &&
      block.type !== 'ArrowFunctionExpression')
  ) {
    scope.rename(oldName, newName);
    return;
  }
  // For such a binding, Babel's Renamer#rename() does nothing besides this
  // traversal and the update of the binding: the binding has no declaration
  // to split or convert, and the function isn't a method.
  const state: RenameState = {binding, oldName, newName};
  traverse.node(
    block,
    {
      ...explodedRenameVisitor,
      shouldSkip: (path: NodePath<>) => skippable.has(path.node),
    },
    binding.scope,
    state,
    binding.scope.path,
    {discriminant: true},
  );
  binding.scope.removeOwnBinding(oldName);
  nullthrows(binding.scope.bindings)[newName] = binding;
  binding.identifier.name = newName;
}

// A copy of the visitor of @babel/traverse 7.29.18's renamer
// (lib/scope/lib/renamer.js), which Babel doesn't export.
const renameVisitor: Visitor<RenameState> = {
  ReferencedIdentifier({node}: NodePath<>, state: RenameState): void {
    if (
      (node.type === 'Identifier' || node.type === 'JSXIdentifier') &&
      node.name === state.oldName
    ) {
      node.name = state.newName;
    }
  },
  Scope(path: NodePath<>, state: RenameState): void {
    if (
      !path.scope.bindingIdentifierEquals(
        state.oldName,
        state.binding.identifier,
      )
    ) {
      path.skip();
      if (path.isMethod()) {
        path.requeueComputedKeyAndDecorators();
      }
      if (path.isFunction()) {
        const kind = path.scope.getOwnBinding(state.oldName)?.kind;
        if (kind != null && kind !== 'param' && kind !== 'local') {
          // $FlowFixMe[incompatible-type] A function has params.
          const params: ReadonlyArray<NodePath<>> = path.get('params');
          for (const param of params) {
            path.context.maybeQueue(param);
          }
        }
      }
      if (path.isSwitchStatement()) {
        // $FlowFixMe[incompatible-type] A switch statement has a discriminant.
        const discriminant: NodePath<> = path.get('discriminant');
        path.context.maybeQueue(discriminant);
      }
    }
  },
  ObjectProperty(
    {node, scope}: NodePath<ObjectProperty>,
    state: RenameState,
  ): void {
    // $FlowFixMe[prop-missing] Read whatever the key is named, if anything.
    const name: unknown = node.key.name;
    if (
      node.shorthand === true &&
      typeof name === 'string' &&
      (name === state.oldName || name === state.newName) &&
      scope.getBindingIdentifier(name) === state.binding.identifier
    ) {
      node.shorthand = false;
      // $FlowFixMe[prop-missing] Parsers record shorthand in `extra` too.
      const extra: ?{shorthand?: boolean} = node.extra;
      if (extra?.shorthand === true) {
        extra.shorthand = false;
      }
    }
  },
  // Babel's explode() splits the renamer's 'AssignmentExpression|
  // ForXStatement|Declaration|VariableDeclarator' key into these, in this
  // order, after the others.
  AssignmentExpression: renameDeclaredIds,
  ForXStatement: renameDeclaredIds,
  Declaration: renameDeclaredIds,
  VariableDeclarator: renameDeclaredIds,
};
const explodedRenameVisitor = traverse.explode(renameVisitor);

function renameDeclaredIds(path: NodePath<>, state: RenameState): void {
  if (path.isVariableDeclaration()) {
    return;
  }
  const ids =
    path.isAssignmentExpression() || path.isForXStatement()
      ? path.getAssignmentIdentifiers()
      : path.getOuterBindingIdentifiers();
  for (const name in ids) {
    if (name === state.oldName) {
      ids[name].name = state.newName;
    }
  }
}

/**
 * For each parameter name, finds the subtrees below `root` with no
 * identifier of that name, which renaming it can skip.
 */
function findRenameSkippableSubtrees(
  root: Node,
  names: ReadonlyArray<string>,
): Map<string, WeakSet<Node>> {
  // One bit per name in the mask that classifies a node. findSkippableSubtrees
  // takes at most 30 traversals, and any later names are renamed in full.
  const bits = new Map<string, number>();
  for (const name of names) {
    if (bits.size < 30 && !bits.has(name)) {
      bits.set(name, 2 ** bits.size);
    }
  }
  const sets = findSkippableSubtrees(
    root,
    bits.size,
    node =>
      node.type === 'Identifier' || node.type === 'JSXIdentifier'
        ? (bits.get(node.name) ?? 0)
        : 0,
    t.VISITOR_KEYS,
  );
  const result = new Map<string, WeakSet<Node>>();
  let i = 0;
  for (const name of bits.keys()) {
    result.set(name, sets[i++]);
  }
  return result;
}
