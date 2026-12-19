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

import type {NodePath, Scope} from '@babel/traverse';
import type {
  File as BabelNodeFile,
  Identifier as BabelNodeIdentifier,
  Node as BabelNode,
} from '@babel/types';

import {traverse} from '@babel/core';
import * as types from '@babel/types';

// Classifies a module's ESM interop from two directions:
//
//   `definesESModuleInterop`   - does the module set `exports.__esModule`?
//   `canDefineESModuleInterop` - could it, anywhere out of view?
//
// The two are not complements, so it takes both to assert that a module has
// no ESM interop.

type MarkerTarget = 'exports' | 'module.exports';

// These checks run on most nodes of every module, so they compare `type` and
// `name` directly rather than through `types.isX(node, opts)`.
function isIdentifierNamed(node: ?BabelNode, name: string): boolean {
  return node?.type === 'Identifier' && node.name === name;
}

// `exports` or `module.exports`
function getExportsObjectKind(node: ?BabelNode): ?MarkerTarget {
  if (node == null) {
    return null;
  }
  if (node.type === 'Identifier') {
    return node.name === 'exports' ? 'exports' : null;
  }
  if (
    node.type === 'MemberExpression' &&
    node.computed !== true &&
    isIdentifierNamed(node.property, 'exports') &&
    isIdentifierNamed(node.object, 'module')
  ) {
    return 'module.exports';
  }
  return null;
}

function isExportsObject(node: BabelNode): boolean {
  return getExportsObjectKind(node) != null;
}

function isKeyNamed(key: BabelNode, name: string): boolean {
  return (
    types.isIdentifier(key, {name}) || types.isStringLiteral(key, {value: name})
  );
}

// `true`, a non-zero number, or `!0` (minified `true`)
function isTruthyConstant(node: BabelNode): boolean {
  if (types.isBooleanLiteral(node)) {
    return node.value === true;
  }
  if (types.isNumericLiteral(node)) {
    return node.value !== 0;
  }
  if (types.isUnaryExpression(node, {operator: '!', prefix: true})) {
    return types.isNumericLiteral(node.argument, {value: 0});
  }
  return false;
}

// A plain property descriptor whose `value` (the last one, as in JS) is truthy.
function isTruthyDescriptor(node: BabelNode): boolean {
  if (!types.isObjectExpression(node)) {
    return false;
  }
  let value = null;
  for (const prop of node.properties) {
    if (!types.isObjectProperty(prop, {computed: false})) {
      return false;
    }
    if (isKeyNamed(prop.key, 'value')) {
      value = prop.value;
    }
  }
  return value != null && isTruthyConstant(value);
}

type Marker = Readonly<{key: BabelNode, target: MarkerTarget}>;

// `Object.defineProperty(exports, '__esModule', {value: <truthy>})` or
// `exports.__esModule = <truthy>`, on `exports` or `module.exports`.
function getMarker(expr: BabelNode): ?Marker {
  if (expr.type === 'CallExpression') {
    const {callee, arguments: args} = expr;
    if (
      args.length !== 3 ||
      !isObjectMethodCall(callee, 'defineProperty') ||
      args[1].type !== 'StringLiteral' ||
      args[1].value !== '__esModule' ||
      !isTruthyDescriptor(args[2])
    ) {
      return null;
    }
    const target = getExportsObjectKind(args[0]);
    return target != null ? {key: args[1], target} : null;
  }
  if (expr.type === 'AssignmentExpression' && expr.operator === '=') {
    const left = expr.left;
    if (
      left.type !== 'MemberExpression' ||
      left.computed === true ||
      !isIdentifierNamed(left.property, '__esModule') ||
      !isTruthyConstant(expr.right)
    ) {
      return null;
    }
    const target = getExportsObjectKind(left.object);
    return target != null ? {key: left.property, target} : null;
  }
  return null;
}

// `Object.<name>`, as a callee
function isObjectMethodCall(callee: BabelNode, name: string): boolean {
  return (
    callee.type === 'MemberExpression' &&
    callee.computed !== true &&
    isIdentifierNamed(callee.property, name) &&
    isIdentifierNamed(callee.object, 'Object')
  );
}

// The markers in an expression statement, including each element of a
// sequence, e.g. `module.exports = fn, module.exports.__esModule = true`, as
// in every helper under `@babel/runtime/helpers/`.
function getMarkers(expr: BabelNode): Array<Marker> {
  if (types.isSequenceExpression(expr)) {
    return expr.expressions.flatMap(getMarkers);
  }
  const marker = getMarker(expr);
  return marker != null ? [marker] : [];
}

// A node and its position in the tree.
type Site = Readonly<{
  node: BabelNode,
  key: ?(string | number),
  parentSite: ?Site,
  scope?: Scope,
}>;

// The site of `path`, with as many ancestors as the checks below look at.
function siteOf(path: NodePath<>, depth: number = 3): Site {
  const parentPath = path.parentPath;
  return {
    node: path.node,
    key: path.key,
    parentSite:
      parentPath != null && depth > 0 ? siteOf(parentPath, depth - 1) : null,
    scope: path.scope,
  };
}

// Whether the site is written to (or deleted) rather than read.
function isWriteTarget({key, parentSite}: Site): boolean {
  const parent = parentSite?.node;
  const grandparent = parentSite?.parentSite?.node;
  return (
    ((types.isAssignmentExpression(parent) ||
      types.isForInStatement(parent) ||
      types.isForOfStatement(parent) ||
      types.isAssignmentPattern(parent)) &&
      key === 'left') ||
    types.isUpdateExpression(parent) ||
    types.isUnaryExpression(parent, {operator: 'delete'}) ||
    types.isArrayPattern(parent) ||
    types.isRestElement(parent) ||
    (types.isObjectProperty(parent) &&
      key === 'value' &&
      types.isObjectPattern(grandparent))
  );
}

// Whether the site is a non-computed property name, as in `x.module` or
// `{module: x}`, rather than a reference.
function isPropertyName({key, parentSite}: Site): boolean {
  const parent = parentSite?.node;
  return (
    ((types.isMemberExpression(parent) ||
      types.isOptionalMemberExpression(parent)) &&
      key === 'property' &&
      parent?.computed !== true) ||
    ((types.isObjectProperty(parent) || types.isObjectMethod(parent)) &&
      key === 'key' &&
      parent?.computed !== true)
  );
}

// Whether the site is the key of a property in an object literal that isn't a
// truthy constant, e.g. `{__esModule: false}`, which could be copied onto the
// exports. A key in an object pattern is only read.
function isFalsifiableObjectKey({key, parentSite}: Site): boolean {
  const parent = parentSite?.node;
  return (
    key === 'key' &&
    (types.isObjectMethod(parent) ||
      (types.isObjectProperty(parent) &&
        !types.isObjectPattern(parentSite?.parentSite?.node) &&
        !isTruthyConstant(parent.value)))
  );
}

function isExportsFreeze(node: BabelNode): boolean {
  return (
    node.type === 'CallExpression' &&
    ['freeze', 'seal', 'preventExtensions'].some(name =>
      isObjectMethodCall(node.callee, name),
    ) &&
    node.arguments.some(arg => isExportsObject(arg))
  );
}

const VISITOR_KEYS: {readonly [type: string]: ReadonlyArray<string>} =
  types.VISITOR_KEYS;

// The nodes that the visitor in `definesESModuleInterop` can reject or learn
// from, which are a small fraction of the nodes in a module.
function mayAffectMarker(node: BabelNode): boolean {
  switch (node.type) {
    case 'Identifier':
      return (
        node.name === 'exports' ||
        node.name === 'module' ||
        node.name === 'Object' ||
        node.name === '__esModule'
      );
    case 'StringLiteral':
      return node.value === '__esModule';
    case 'MemberExpression':
      return isIdentifierNamed(node.object, 'module');
    case 'CallExpression':
      return isIdentifierNamed(node.callee.object, 'Object');
    case 'AssignmentExpression':
      return isIdentifierNamed(node.left.property, '__esModule');
    default:
      return false;
  }
}

// A leaf that `mayAffectMarker` rejects, which the walk skips without a call.
// About half the nodes in a module are one.
function isInertLeaf(node: BabelNode): boolean {
  switch (node.type) {
    case 'Identifier':
      return (
        node.typeAnnotation == null &&
        node.decorators == null &&
        !mayAffectMarker(node)
      );
    case 'StringLiteral':
      return node.value !== '__esModule';
    case 'NumericLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
    case 'ThisExpression':
      return true;
    default:
      return false;
  }
}

// A node visitor, given the node's key and parent and a function that builds
// its site with up to `ancestors` (default 3) ancestors, for the few nodes
// that need more than the parent.
type Visitor = (
  node: BabelNode,
  key: ?(string | number),
  parent: ?BabelNode,
  getSite: (ancestors?: number) => Site,
) => boolean;

// Visits every node that `mayAffectMarker` accepts in pre-order, as Babel's
// traversal does, until `visit` returns false. Much cheaper than `traverse`
// when no scope information is needed.
function walk(root: BabelNode, visit: Visitor): boolean {
  // The nodes from the root to the one being visited, and their keys.
  const nodes: Array<BabelNode> = [];
  const keys: Array<?(string | number)> = [];
  let depth = 0;
  let site: ?Site = null;
  const siteAt = (d: number, ancestors: number): Site => ({
    node: nodes[d],
    key: keys[d],
    parentSite: d > 0 && ancestors > 0 ? siteAt(d - 1, ancestors - 1) : null,
  });
  const getSite = (ancestors: number = 3): Site => {
    if (ancestors !== 3) {
      return siteAt(depth, ancestors);
    }
    const current = site ?? siteAt(depth, 3);
    site = current;
    return current;
  };
  const visitNode = (node: BabelNode, key: ?(string | number)): boolean => {
    nodes[depth] = node;
    keys[depth] = key;
    site = null;
    if (
      mayAffectMarker(node) &&
      !visit(node, key, depth > 0 ? nodes[depth - 1] : null, getSite)
    ) {
      return false;
    }
    const childKeys = VISITOR_KEYS[node.type];
    if (childKeys == null) {
      return true;
    }
    depth++;
    for (let k = 0; k < childKeys.length; k++) {
      const childKey = childKeys[k];
      // $FlowFixMe[invalid-computed-prop] Visitor keys name fields of this node type.
      const child: ?BabelNode | ReadonlyArray<?BabelNode> = node[childKey];
      if (child == null || (!Array.isArray(child) && isInertLeaf(child))) {
        continue;
      }
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++) {
          const element = child[i];
          if (
            element != null &&
            !isInertLeaf(element) &&
            !visitNode(element, i)
          ) {
            return false;
          }
        }
      } else if (!visitNode(child, childKey)) {
        return false;
      }
    }
    depth--;
    return true;
  };
  return visitNode(root, null);
}

// Whether an identifier with this key and parent is the object of a member
// expression or a call argument, e.g. `exports.foo` or `fn(exports)`, so is
// read rather than bound, written or used as a property name.
function isPlainReference(
  key: ?(string | number),
  parent: ?BabelNode,
): boolean {
  return (
    (key === 'object' && parent?.type === 'MemberExpression') ||
    (typeof key === 'number' && parent?.type === 'CallExpression')
  );
}

// Whether a marker on `module.exports` follows the expression at `site`,
// either later in an enclosing sequence expression or in a later top-level
// statement, up to the one at `lastMarkerStatementIdx`.
function isFollowedByMarker(
  site: Site,
  lastMarkerStatementIdx: number,
): boolean {
  let current = site;
  let parentSite = current.parentSite;
  while (parentSite?.node.type === 'SequenceExpression') {
    const idx = current.key;
    const {expressions} = parentSite.node;
    if (
      typeof idx === 'number' &&
      expressions
        .slice(idx + 1)
        .some(expr => getMarker(expr)?.target === 'module.exports')
    ) {
      return true;
    }
    current = parentSite;
    parentSite = current.parentSite;
  }
  const statementIdx = parentSite?.key;
  return (
    parentSite?.node.type === 'ExpressionStatement' &&
    parentSite.parentSite?.node.type === 'Program' &&
    typeof statementIdx === 'number' &&
    statementIdx < lastMarkerStatementIdx
  );
}

// Whether a statement can return from the module itself, which parsers accept
// with `allowReturnOutsideFunction`. Only nested statements are searched, as a
// `return` within an expression belongs to a function.
function canReturn(node: BabelNode): boolean {
  if (node.type === 'ReturnStatement') {
    return true;
  }
  if (
    types.isFunction(node) ||
    !(
      types.isStatement(node) ||
      types.isSwitchCase(node) ||
      types.isCatchClause(node)
    )
  ) {
    return false;
  }
  return (VISITOR_KEYS[node.type] ?? []).some(key => {
    // $FlowFixMe[invalid-computed-prop] Visitor keys name fields of this node type.
    const child: ?BabelNode | ReadonlyArray<?BabelNode> = node[key];
    return Array.isArray(child)
      ? child.some(element => element != null && canReturn(element))
      : child != null && canReturn(child);
  });
}

const SHADOWABLE_NAMES: ReadonlySet<string> = new Set([
  'exports',
  'module',
  'Object',
]);

/**
 * Returns whether the (transformed) module ends up with a truthy
 * `__esModule` on its exports, by setting it at the top level and keeping it.
 * Recognizes:
 *
 *   Object.defineProperty(exports, '__esModule', {value: true})
 *     (Metro's import-export-plugin, Babel, tsc, Rollup)
 *   Object.defineProperty(module.exports, '__esModule', {value: true})
 *   exports.__esModule = true
 *     (Babel with `loose: true`, older tsc)
 *   module.exports = fn, module.exports.__esModule = true, ...
 *     (`@babel/runtime/helpers/`)
 *
 * The module only counts if nothing can undo the marker: `exports`, `module`
 * and `Object` are not shadowed at the top level, `exports` is never
 * reassigned, `module` is only used as `module.exports`, `__esModule` is
 * otherwise only read, compared or the key of a truthy constant in an object
 * literal, the exports are never frozen, the module never returns early, and
 * each `module.exports` reassignment is followed by a marker on
 * `module.exports`, either in a later top-level statement or later in the same
 * sequence expression. Writes under a computed key are assumed not to target
 * `__esModule`, as in Babel's and tsc's `export *`, which skip it.
 *
 * With `isMarkedByModuleSystem`, the module system sets `exports.__esModule`
 * before the module runs, so the module needs no marker of its own to count.
 */
export function definesESModuleInterop(
  ast: BabelNodeFile,
  {
    isMarkedByModuleSystem = false,
  }: Readonly<{isMarkedByModuleSystem?: boolean}> = {},
): boolean {
  const body = ast.program.body;
  const statementMarkers = body.map(stmt =>
    types.isExpressionStatement(stmt) ? getMarkers(stmt.expression) : [],
  );
  if (
    !(
      isMarkedByModuleSystem ||
      statementMarkers.some(markers => markers.length > 0)
    ) ||
    body.some(canReturn)
  ) {
    return false;
  }

  // A reassignment of `module.exports` before this statement is made good by
  // the marker in it.
  const lastStatementIdx = statementMarkers.findLastIndex(markers =>
    markers.some(marker => marker.target === 'module.exports'),
  );

  // Returns a visitor that returns false once the marker may not survive.
  // `isBound` says whether a name refers to a local binding at the site.
  const createVisitor = (
    isBound: (site: Site, name: string) => boolean,
  ): Visitor => {
    const markerKeys = new Set<BabelNode>();
    return (node, key, parent, getSite) => {
      switch (node.type) {
        case 'AssignmentExpression': {
          const marker = getMarker(node);
          if (marker != null) {
            markerKeys.add(marker.key);
          }
          return true;
        }
        case 'CallExpression': {
          const marker = getMarker(node);
          if (marker != null) {
            markerKeys.add(marker.key);
          }
          return !isExportsFreeze(node);
        }
        case 'StringLiteral':
          // A comparison such as `key === "__esModule"` in Babel's `export *`
          return (
            node.value !== '__esModule' ||
            markerKeys.has(node) ||
            (parent?.type === 'BinaryExpression' &&
              ['===', '!==', '==', '!='].includes(parent.operator))
          );
        case 'Identifier': {
          const name = node.name;
          if (
            (name !== '__esModule' &&
              name !== 'exports' &&
              name !== 'module') ||
            markerKeys.has(node) ||
            (name === 'exports' && isPlainReference(key, parent)) ||
            (name === 'module' &&
              key === 'object' &&
              getExportsObjectKind(parent) === 'module.exports')
          ) {
            return true;
          }
          const site = getSite();
          if (name === '__esModule') {
            // A read such as `e && e.__esModule` in Babel's interop helper
            const {parentSite} = site;
            return (
              parentSite != null &&
              isPropertyName(site) &&
              !isFalsifiableObjectKey(site) &&
              !isWriteTarget(parentSite)
            );
          }
          return (
            isPropertyName(site) ||
            isBound(site, name) ||
            (name === 'exports' && !isWriteTarget(site))
          );
        }
        case 'MemberExpression': {
          if (getExportsObjectKind(node) !== 'module.exports') {
            return true;
          }
          const site = getSite();
          if (isBound(site, 'module')) {
            return true;
          }
          if (
            parent?.type === 'AssignmentExpression' &&
            parent.operator === '=' &&
            key === 'left'
          ) {
            const assignmentSite = getSite(Infinity).parentSite;
            return (
              assignmentSite != null &&
              isFollowedByMarker(assignmentSite, lastStatementIdx)
            );
          }
          return !isWriteTarget(site);
        }
        default:
          return true;
      }
    };
  };

  // Most modules never bind these names, so first try without scopes.
  let needsScope = false;
  const visitWithoutScope = createVisitor(() => false);
  const keepsMarker = walk(ast, (node, key, parent, getSite) => {
    if (
      node.type === 'Identifier' &&
      SHADOWABLE_NAMES.has(node.name) &&
      parent != null &&
      !isPlainReference(key, parent) &&
      types.isBinding(
        node,
        parent,
        getSite().parentSite?.parentSite?.node ?? undefined,
      )
    ) {
      needsScope = true;
      return false;
    }
    return visitWithoutScope(node, key, parent, getSite);
  });
  if (!needsScope) {
    return keepsMarker;
  }

  let keepsMarkerWithScope = true;
  const visitWithScope = createVisitor(
    (site, name) => site.scope != null && site.scope.getBinding(name) != null,
  );
  traverse(ast, {
    enter(path) {
      if (
        (path.isProgram() &&
          [...SHADOWABLE_NAMES].some(
            name => path.scope.getBinding(name) != null,
          )) ||
        !visitWithScope(path.node, path.key, path.parent, ancestors =>
          siteOf(path, ancestors),
        )
      ) {
        keepsMarkerWithScope = false;
        path.stop();
      }
    },
  });
  return keepsMarkerWithScope;
}

// Collects the `exports`/`module` identifiers of the top-level export writes
// we can fully account for: `module.exports = <value>`,
// `exports.<name> = <value>` and `module.exports.<name> = <value>`.
function collectAccountedExportsRefs(
  ast: BabelNodeFile,
): Set<BabelNodeIdentifier> {
  const accounted = new Set<BabelNodeIdentifier>();
  const accountForExportsObject = (node: BabelNode): boolean => {
    if (!isExportsObject(node)) {
      return false;
    }
    if (types.isIdentifier(node)) {
      accounted.add(node);
    } else if (types.isMemberExpression(node)) {
      const {object, property} = node;
      if (types.isIdentifier(object) && types.isIdentifier(property)) {
        accounted.add(object);
        accounted.add(property);
      }
    }
    return true;
  };

  for (const stmt of ast.program.body) {
    if (!types.isExpressionStatement(stmt)) {
      continue;
    }
    const expr = stmt.expression;
    if (!types.isAssignmentExpression(expr) || expr.operator !== '=') {
      continue;
    }
    const left = expr.left;
    if (
      !accountForExportsObject(left) &&
      types.isMemberExpression(left, {computed: false})
    ) {
      accountForExportsObject(left.object);
    }
  }
  return accounted;
}

// Free identifiers a module can read without reaching anything outside it.
// `__DEV__` is a boolean defined by Metro's prelude, and is only inlined in
// production builds.
const SAFE_FREE_IDENTIFIERS: ReadonlySet<string> = new Set([
  '__DEV__',
  'exports',
  'module',
  'undefined',
  'NaN',
  'Infinity',
]);

// Property names that reach built-ins or a caller (e.g. `({}).constructor` is
// `Object`), define or look up a property under a computed name, or expose
// an object keyed by regular expression group names.
const UNSAFE_PROPERTY_NAMES: ReadonlySet<string> = new Set([
  'arguments',
  'callee',
  'caller',
  'constructor',
  'groups',
  '__proto__',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

function hasUnsafePropertyName(key: BabelNode): boolean {
  return (
    (types.isIdentifier(key) && UNSAFE_PROPERTY_NAMES.has(key.name)) ||
    (types.isStringLiteral(key) && UNSAFE_PROPERTY_NAMES.has(key.value))
  );
}

function isFreeIdentifier(path: NodePath<>, name: string): boolean {
  return (
    !SAFE_FREE_IDENTIFIERS.has(name) && path.scope.getBinding(name) == null
  );
}

// Whether the node could let the module reach a value from outside itself,
// or define a property under a key that isn't literally in the source.
function isOpenWorld(path: NodePath<>): boolean {
  const node = path.node;
  const parent = path.parentPath?.node;
  if (
    types.isThisExpression(node) ||
    types.isNewExpression(node) ||
    types.isMetaProperty(node) ||
    types.isWithStatement(node) ||
    types.isClass(node) ||
    types.isSpreadElement(node) ||
    types.isYieldExpression(node) ||
    types.isRegExpLiteral(node) ||
    (types.isRestElement(node) && types.isObjectPattern(parent))
  ) {
    return true;
  }
  // A function a caller can pass values into, e.g. `Object`. Only an
  // immediately invoked function's arguments are known, and only if it has no
  // name to return or store itself by.
  if (
    types.isFunction(node) &&
    node.params.length > 0 &&
    !(
      types.isCallExpression(parent) &&
      path.key === 'callee' &&
      node.id == null
    )
  ) {
    return true;
  }
  if (
    types.isMemberExpression(node) ||
    types.isOptionalMemberExpression(node)
  ) {
    return node.computed === true
      ? !types.isNumericLiteral(node.property)
      : hasUnsafePropertyName(node.property);
  }
  if (types.isObjectProperty(node) || types.isObjectMethod(node)) {
    return node.computed === true || hasUnsafePropertyName(node.key);
  }
  // Writes to globals, e.g. `onload = ...`
  if (
    types.isAssignmentExpression(node) ||
    ((types.isForInStatement(node) || types.isForOfStatement(node)) &&
      !types.isVariableDeclaration(node.left))
  ) {
    return Object.keys(types.getBindingIdentifiers(node.left)).some(name =>
      isFreeIdentifier(path, name),
    );
  }
  if (types.isUpdateExpression(node) && types.isIdentifier(node.argument)) {
    return isFreeIdentifier(path, node.argument.name);
  }
  if (path.isReferencedIdentifier() && types.isIdentifier(node)) {
    return isFreeIdentifier(path, node.name);
  }
  return false;
}

// `exports.a`, `module.exports.a` or either with a literal key, which no
// accessor defines unless the module makes a call to define one.
function isOwnExportsMember(node: BabelNode): boolean {
  return (
    node.type === 'MemberExpression' &&
    isExportsObject(node.object) &&
    (node.computed !== true
      ? node.property.type === 'Identifier'
      : node.property.type === 'StringLiteral' ||
        node.property.type === 'NumericLiteral')
  );
}

type SelfContainedContext = Readonly<{
  // The names that the module declares at its top level.
  locals: ReadonlySet<string>,
  // Whether a `require` also counts, which runs the top level of the module
  // that is required. So does reading a property of what it returns, e.g.
  // `require('./a').default`, on the assumption that no accessor defines the
  // property: the required module can't define one while its own top level is
  // self-contained in this sense, but any code that has its exports can later.
  allowsRequires: boolean,
}>;

// A call to the module's `require`, which `collectDependencies` leaves as
// `require(<dependency map>[0])`.
function isRequireCall(node: BabelNode, locals: ReadonlySet<string>): boolean {
  return (
    node.type === 'CallExpression' &&
    isIdentifierNamed(node.callee, 'require') &&
    !locals.has('require')
  );
}

// Whether evaluating the expression at the top level of a module runs no code
// outside the module: no call, and no read or write that an accessor can
// intercept.
function isSelfContainedExpression(
  node: BabelNode,
  context: SelfContainedContext,
): boolean {
  const {locals} = context;
  const isSelfContained = (child: ?BabelNode) =>
    child != null && isSelfContainedExpression(child, context);
  switch (node.type) {
    case 'Identifier':
      return (
        locals.has(node.name) ||
        node.name === 'exports' ||
        node.name === 'undefined'
      );
    case 'StringLiteral':
    case 'NumericLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      return true;
    case 'MemberExpression':
      return (
        isExportsObject(node) ||
        isOwnExportsMember(node) ||
        (context.allowsRequires &&
          isRequireCall(node.object, locals) &&
          (node.computed !== true || node.property.type === 'StringLiteral'))
      );
    case 'AssignmentExpression':
      return (
        node.operator === '=' &&
        ((node.left.type === 'Identifier' && locals.has(node.left.name)) ||
          getExportsObjectKind(node.left) === 'module.exports' ||
          isOwnExportsMember(node.left)) &&
        isSelfContained(node.right)
      );
    case 'SequenceExpression':
      return node.expressions.every(isSelfContained);
    case 'ConditionalExpression':
      return (
        isSelfContained(node.test) &&
        isSelfContained(node.consequent) &&
        isSelfContained(node.alternate)
      );
    case 'LogicalExpression':
      return isSelfContained(node.left) && isSelfContained(node.right);
    case 'UnaryExpression':
      return (
        (node.operator === '!' ||
          node.operator === 'void' ||
          node.operator === 'typeof') &&
        isSelfContained(node.argument)
      );
    case 'ObjectExpression':
      // A method or a spread has no `value`.
      return node.properties.every(
        property =>
          property.computed !== true && isSelfContained(property.value),
      );
    case 'ArrayExpression':
      return (node.elements ?? []).every(
        element => element == null || isSelfContained(element),
      );
    case 'CallExpression':
      // Defining the marker is the one call that is known to run no other code.
      return (
        getMarker(node) != null ||
        (context.allowsRequires && isRequireCall(node, locals))
      );
    default:
      return false;
  }
}

function isSelfContainedStatement(
  node: BabelNode,
  context: SelfContainedContext,
): boolean {
  switch (node.type) {
    case 'FunctionDeclaration':
    case 'EmptyStatement':
      return true;
    case 'ExpressionStatement':
      return isSelfContainedExpression(node.expression, context);
    case 'VariableDeclaration':
      return node.declarations.every(
        ({id, init}) =>
          id.type === 'Identifier' &&
          (init == null || isSelfContainedExpression(init, context)),
      );
    default:
      return false;
  }
}

// Whether loading the module runs no code outside the module, i.e. every
// statement at its top level is self-contained.
function hasSelfContainedTopLevel(
  ast: BabelNodeFile,
  {allowsRequires}: Readonly<{allowsRequires: boolean}>,
): boolean {
  const body = ast.program.body;
  const locals = new Set<string>();
  for (const statement of body) {
    for (const name of Object.keys(
      types.getOuterBindingIdentifiers(statement),
    )) {
      locals.add(name);
    }
  }
  const context = {allowsRequires, locals};
  return body.every(statement => isSelfContainedStatement(statement, context));
}

function assignsModuleExports(root: BabelNode): boolean {
  return !walk(
    root,
    (node, key) =>
      !(key === 'left' && getExportsObjectKind(node) === 'module.exports'),
  );
}

// Whether a function in the node assigns to `module.exports`, which it can do
// at any time after the module has loaded.
function hasFunctionAssigningModuleExports(node: BabelNode): boolean {
  if (types.isFunction(node)) {
    return assignsModuleExports(node);
  }
  return (VISITOR_KEYS[node.type] ?? []).some(key => {
    // $FlowFixMe[invalid-computed-prop] Visitor keys name fields of this node type.
    const child: ?BabelNode | ReadonlyArray<?BabelNode> = node[key];
    return Array.isArray(child)
      ? child.some(
          element =>
            element != null && hasFunctionAssigningModuleExports(element),
        )
      : child != null && hasFunctionAssigningModuleExports(child);
  });
}

/**
 * For a module that `definesESModuleInterop` accepts: returns whether another
 * module may get the module's exports before the module replaces them, by
 * requiring it while it is loading or, where a function replaces them,
 * afterwards. Hermes caches the first result of a `require`, so a later one
 * then returns the exports that were replaced.
 *
 * Other code can only run while the module loads if the module runs it. So
 * this returns false for a module that never assigns to `module.exports`, and
 * for one that only does so at its top level, where every statement is
 * self-contained: it makes no call, and no read or write that an accessor can
 * intercept. Where the top level is self-contained apart from requires, it
 * returns `'during-its-requires'`: only code that those requires run can get
 * the exports that are replaced (see `loadRunsOnlyRequires`).
 */
export function mayReplaceRequiredExports(
  ast: BabelNodeFile,
): boolean | 'during-its-requires' {
  if (!assignsModuleExports(ast)) {
    return false;
  }
  if (hasFunctionAssigningModuleExports(ast)) {
    return true;
  }
  if (hasSelfContainedTopLevel(ast, {allowsRequires: false})) {
    return false;
  }
  return loadRunsOnlyRequires(ast) ? 'during-its-requires' : true;
}

/**
 * Returns whether loading the module runs no code outside the module other
 * than the top level of each module that it requires: its own top level is
 * self-contained apart from requires and reads of a property of what one
 * returns. The latter assumes that no code has defined an accessor for the
 * property on the exports of a module that had already loaded.
 */
export function loadRunsOnlyRequires(ast: BabelNodeFile): boolean {
  return hasSelfContainedTopLevel(ast, {allowsRequires: true});
}

/**
 * Returns whether the module might define `exports.__esModule` anywhere,
 * i.e. whether `definesESModuleInterop` returning false could be a false
 * negative (e.g. a bundle handing its exports to webpack's
 * `__webpack_require__.r`, or `module.exports = new Proxy(...)`).
 *
 * Returns false only for a closed world: `__esModule` occurs nowhere,
 * `exports` and `module` occur only as targets of export writes we can
 * enumerate, and the module neither reads nor writes globals other than
 * those, takes no values from callers, can't reach a built-in (no `this`,
 * `new`, classes, regular expressions or `.constructor`) and can't define a
 * property under a key that isn't literally in the source (no computed keys
 * or spread).
 */
export function canDefineESModuleInterop(ast: BabelNodeFile): boolean {
  const accounted = collectAccountedExportsRefs(ast);
  let unsafe = false;
  traverse(ast, {
    enter(path) {
      const node = path.node;
      if (
        isOpenWorld(path) ||
        types.isIdentifier(node, {name: '__esModule'}) ||
        types.isStringLiteral(node, {value: '__esModule'}) ||
        ((types.isIdentifier(node, {name: 'exports'}) ||
          types.isIdentifier(node, {name: 'module'})) &&
          !accounted.has(node))
      ) {
        unsafe = true;
        path.stop();
      }
    },
  });
  return unsafe;
}
