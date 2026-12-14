/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

import type {PluginObj} from '@babel/core';
import type {NodePath, VisitNode, Visitor} from '@babel/traverse';
import typeof Traverse from '@babel/traverse';
import type {
  ArrowFunctionExpression as BabelNodeArrowFunctionExpression,
  BinaryExpression as BabelNodeBinaryExpression,
  ConditionalExpression as BabelNodeConditionalExpression,
  FunctionDeclaration as BabelNodeFunctionDeclaration,
  FunctionExpression as BabelNodeFunctionExpression,
  IfStatement as BabelNodeIfStatement,
  LogicalExpression as BabelNodeLogicalExpression,
  Node as BabelNode,
  Program as BabelNodeProgram,
  UnaryExpression as BabelNodeUnaryExpression,
} from '@babel/types';
// This is only a typeof import, no runtime dependency exists
// eslint-disable-next-line import/no-extraneous-dependencies
import typeof * as Types from '@babel/types';

import findSkippableSubtrees from './utils/findSkippableSubtrees';
import needsBlockHoisting from './utils/needsBlockHoisting';

type State = {
  stripped: boolean,
  droppedNodes: Set<BabelNode>,
  // Subtrees with no node that the main traversal acts on.
  skippable: WeakSet<BabelNode>,
  // Subtrees with no node that the traversal on exiting the program acts on.
  exitSkippable: WeakSet<BabelNode>,
};

// The bits of each traversal in `classify`'s mask, in the order of
// `findSkippableSubtrees`' result.
const MAIN = 1;
const EXIT = 2;

// The parts of Babel's plugin pass, which plugin visitors are called with,
// that tell whether the plugin runs alone.
type PluginPass = {
  file: {opts: {plugins: ReadonlyArray<{key: unknown, ...}>, ...}, ...},
  key: unknown,
  ...
};

function isOnlyPluginInPass(state: State): boolean {
  // $FlowFixMe[incompatible-type] Babel calls plugin visitors with the plugin pass.
  const pass: PluginPass = state;
  const plugins = pass.file.opts.plugins;
  return plugins.length === 1 && plugins[0].key === pass.key;
}

const UNSAFE_TO_FOLD: ReadonlySet<string> = new Set([
  'AssignmentExpression',
  'CallExpression',
  // This will mark `foo?.()` as unsafe, so it is not replaced with `undefined`
  // down the line. We saw this case in the wild, where the unary expression
  // `void foo?.()` was replaced with `undefined` resulting in the expression
  // call being skipped.
  'OptionalCallExpression',
  // Babel evaluates a sequence to its last operand, so side effects in the
  // leading operands (e.g. `(i++, false)`) would otherwise be lost.
  'AwaitExpression',
  'NewExpression',
  'TaggedTemplateExpression',
  'UpdateExpression',
  'YieldExpression',
]);

function isUnsafeToFold(node: BabelNode): boolean {
  return (
    UNSAFE_TO_FOLD.has(node.type) ||
    (node.type === 'UnaryExpression' && node.operator === 'delete')
  );
}

export default function constantFoldingPlugin(context: {
  types: Types,
  traverse: Traverse,
  ...
}): PluginObj<State> {
  const t = context.types;
  const {isLiteral, isVariableDeclarator, isUnaryExpression} = t;

  const traverse = context.traverse;
  const blockTypes: ReadonlySet<string> = new Set(t.FLIPPED_ALIAS_KEYS.Block);

  const evaluate = function (path: NodePath<>): {
    confident: boolean,
    value: unknown,
  } {
    if (isUnaryExpression(path.node) && path.node.operator === 'void') {
      // Void expressions always evaluate to undefined but would rarely be used
      // to express a constant (with the exception of `void 0`). More often,
      // they are used to discard the value of a side-effectful expression, so
      // are unsafe to fold. Conservatively, evaluate to undefined only if the
      // argument is a literal.
      if (isLiteral(path.node.argument)) {
        return {confident: true, value: undefined};
      }
      return {confident: false, value: null};
    }

    try {
      const root = path.node;
      let safe = true;
      t.traverseFast(root, node => {
        if (node !== root && isUnsafeToFold(node)) {
          safe = false;
        }
      });
      if (!safe) {
        return {confident: false, value: null};
      }
      const evaluated = path.evaluate();
      return {confident: evaluated.confident, value: evaluated.value};
    } catch {
      return {confident: false, value: null};
    }
  };

  const FunctionDeclaration = {
    exit(path: NodePath<BabelNodeFunctionDeclaration>, state: State): void {
      const binding =
        path.node.id != null && path.scope.parent.getBinding(path.node.id.name);

      if (
        binding &&
        !binding.referenced &&
        binding.constantViolations.every(violation =>
          violation.isDescendant(path),
        )
      ) {
        state.stripped = true;
        path.remove();
      }
    },
  };

  const FunctionExpression: VisitNode<
    BabelNodeFunctionExpression | BabelNodeArrowFunctionExpression,
    State,
  > =
    // $FlowFixMe[incompatible-type]
    {
      exit(path, state) {
        const parentPath = path.parentPath;
        const parentNode = parentPath?.node;

        if (isVariableDeclarator(parentNode) && parentNode.id.name != null) {
          const binding = parentPath?.scope.getBinding(parentNode.id.name);

          if (
            binding &&
            !binding.referenced &&
            binding.constantViolations.every(violation =>
              violation.isDescendant(path),
            )
          ) {
            state.stripped = true;
            parentPath?.remove();
          }
        }
      },
    };

  const Conditional: VisitNode<
    BabelNodeIfStatement | BabelNodeConditionalExpression,
    State,
  > =
    // $FlowFixMe[incompatible-type]
    {
      exit(path, state): void {
        const node = path.node;
        const result = evaluate(path.get('test'));

        if (result.confident) {
          state.stripped = true;

          // `var`s are hoisted out of the branch that is dropped. Keep a bare
          // declaration for those still used outside it, so they read as
          // `undefined` instead of throwing a ReferenceError.
          // $FlowFixMe[incompatible-type] get() with a union key is typed as possibly an array.
          const dropped: NodePath<> = path.get(
            result.value ? 'alternate' : 'consequent',
          );
          const hoisted = new Set<string>();
          // Bindings are only recomputed once the whole pass ends, so they
          // still list paths in branches dropped earlier in this pass.
          const outside = (p: NodePath<>) =>
            p.findParent(a => state.droppedNodes.has(a.node)) == null;
          const collect = (declaration: NodePath<>) => {
            if (!declaration.isVariableDeclaration({kind: 'var'})) {
              return;
            }
            // Look the name up where the var is hoisted to, which is not
            // necessarily the declaration's own scope (e.g. in a catch clause
            // whose param has the same name).
            const varScope =
              declaration.scope.getFunctionParent() ??
              declaration.scope.getProgramParent();
            for (const name of Object.keys(
              declaration.getBindingIdentifiers(),
            )) {
              const binding = varScope.getBinding(name);
              // A param, or a function declared before the branch, binds the
              // name already. The var shadows a function or class expression's
              // own name ('local'), so it must be kept.
              if (
                binding?.kind !== 'var' &&
                // $FlowFixMe[invalid-compare] Babel's BindingKind libdef is missing 'local'.
                binding?.kind !== 'local'
              ) {
                continue;
              }
              const writes = [binding.path, ...binding.constantViolations];
              if (
                !writes.some(p => p.isVariableDeclarator() && outside(p)) &&
                (binding.referencePaths.some(outside) ||
                  binding.constantViolations.some(outside))
              ) {
                hoisted.add(name);
              }
            }
          };
          if (dropped.node != null) {
            state.droppedNodes.add(dropped.node);
            collect(dropped);
            dropped.traverse({
              // Vars in nested functions and static blocks are scoped to
              // them, so there is nothing to collect there.
              FunctionParent(p: NodePath<>) {
                p.skip();
              },
              VariableDeclaration: collect,
            });
          }
          const scope =
            path.scope.getFunctionParent() ?? path.scope.getProgramParent();
          for (const name of hoisted) {
            scope.push({id: t.identifier(name)});
          }

          if (result.value || node.alternate) {
            const valueIsTruthy = Boolean(result.value);
            // $FlowFixMe[incompatible-type]
            path.replaceWith(valueIsTruthy ? node.consequent : node.alternate);
          } else if (!result.value) {
            path.remove();
          }
        }
      },
    };

  const Expression: VisitNode<
    BabelNodeUnaryExpression | BabelNodeBinaryExpression,
    State,
  > =
    // $FlowFixMe[incompatible-type]
    {
      exit(path) {
        const result = evaluate(path);

        if (result.confident) {
          path.replaceWith(
            typeof result.value === 'undefined' &&
              path.scope.hasBinding('undefined', true)
              ? path.scope.buildUndefinedNode()
              : t.valueToNode(result.value),
          );
          path.skip();
        }
      },
    };

  const LogicalExpression = {
    exit(path: NodePath<BabelNodeLogicalExpression>) {
      const node = path.node;
      const result = evaluate(path.get('left'));

      if (result.confident) {
        const value = result.value;

        switch (node.operator) {
          case '||':
            path.replaceWith(value ? node.left : node.right);
            break;

          case '&&':
            path.replaceWith(value ? node.right : node.left);
            break;

          case '??':
            path.replaceWith(value == null ? node.right : node.left);
            break;
        }
      }
    },
  };

  // The main traversal folds expressions.
  const foldVisitor: Visitor<State> = {
    BinaryExpression: Expression,
    // $FlowFixMe[incompatible-type]
    LogicalExpression,
    UnaryExpression: Expression,
  };
  // The traversal on exiting the program strips unused functions and
  // branches.
  const exitVisitor: Visitor<State> = {
    ArrowFunctionExpression: FunctionExpression,
    ConditionalExpression: Conditional,
    // $FlowFixMe[incompatible-type]
    FunctionDeclaration,
    FunctionExpression,
    IfStatement: Conditional,
  };
  const foldableTypes: ReadonlySet<string> = new Set(Object.keys(foldVisitor));
  const strippableTypes: ReadonlySet<string> = new Set(
    Object.keys(exitVisitor),
  );
  // Which traversals act on a node: the main traversal, including Babel's
  // blockHoist plugin, and the traversal on exiting the program. Neither
  // creates a node that the other acts on, so the subtrees found before the
  // main traversal can still be skipped after it.
  const classify = (node: BabelNode): number =>
    (foldableTypes.has(node.type) || needsBlockHoisting(node, blockTypes)
      ? MAIN
      : 0) + (strippableTypes.has(node.type) ? EXIT : 0);

  const Program = {
    enter(path: NodePath<BabelNodeProgram>, state: State): void {
      state.stripped = false;
      state.droppedNodes = new Set();
      // Most of a module has nothing to fold or strip, so don't descend into
      // those subtrees. Skipping a subtree in the main traversal skips it for
      // every plugin in the pass, and another plugin can change a subtree
      // after this scan, so skip only when this plugin runs alone.
      const [skippable, exitSkippable] = isOnlyPluginInPass(state)
        ? findSkippableSubtrees(path.node, 2, classify, t.VISITOR_KEYS)
        : [new WeakSet<BabelNode>(), new WeakSet<BabelNode>()];
      state.skippable = skippable;
      state.exitSkippable = exitSkippable;
    },

    exit(path: NodePath<BabelNodeProgram>, state: State): void {
      const {exitSkippable} = state;
      path.traverse(
        {
          ...exitVisitor,
          shouldSkip: (path: NodePath<>) => exitSkippable.has(path.node),
        },
        state,
      );

      if (state.stripped) {
        traverse.cache.clearScope();
        path.scope.crawl();

        // Re-traverse all program, if we removed any blocks. Manually re-call
        // enter and exit, because traversing a Program node won't call them.
        Program.enter(path, state);
        path.traverse(visitor, state);
        Program.exit(path, state);
      }
    },
  };

  const skipIfSkippable = (path: NodePath<>, state: State): void => {
    if (state.skippable.has(path.node)) {
      path.skip();
    }
  };
  const visitor: Visitor<State> = {
    ...foldVisitor,
    Program: {...Program}, // Babel mutates objects passed.
    // A plugin's visitor can't take `shouldSkip`, so skip at the types that
    // most often root a skippable subtree. In sampled release modules, these
    // root ~99% of the nodes that checking at every type skips.
    ArrayExpression: skipIfSkippable,
    ArrowFunctionExpression: skipIfSkippable,
    AssignmentExpression: skipIfSkippable,
    BlockStatement: skipIfSkippable,
    CallExpression: skipIfSkippable,
    ClassMethod: skipIfSkippable,
    ExpressionStatement: skipIfSkippable,
    FunctionDeclaration: skipIfSkippable,
    FunctionExpression: skipIfSkippable,
    IfStatement: skipIfSkippable,
    MemberExpression: skipIfSkippable,
    ObjectExpression: skipIfSkippable,
    ObjectMethod: skipIfSkippable,
    ObjectProperty: skipIfSkippable,
    ReturnStatement: skipIfSkippable,
    SequenceExpression: skipIfSkippable,
    VariableDeclaration: skipIfSkippable,
    VariableDeclarator: skipIfSkippable,
  };

  return {visitor};
}
