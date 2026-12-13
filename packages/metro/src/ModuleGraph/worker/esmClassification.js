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

// `exports` or `module.exports`
function getExportsObjectKind(node: ?BabelNode): ?MarkerTarget {
  if (types.isIdentifier(node, {name: 'exports'})) {
    return 'exports';
  }
  if (
    node != null &&
    types.isMemberExpression(node, {computed: false}) &&
    types.isIdentifier(node.object, {name: 'module'}) &&
    types.isIdentifier(node.property, {name: 'exports'})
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
  if (types.isCallExpression(expr)) {
    const {callee, arguments: args} = expr;
    if (
      !types.isMemberExpression(callee, {computed: false}) ||
      !types.isIdentifier(callee.object, {name: 'Object'}) ||
      !types.isIdentifier(callee.property, {name: 'defineProperty'}) ||
      args.length !== 3 ||
      !types.isStringLiteral(args[1], {value: '__esModule'}) ||
      !isTruthyDescriptor(args[2])
    ) {
      return null;
    }
    const target = getExportsObjectKind(args[0]);
    return target != null ? {key: args[1], target} : null;
  }
  if (types.isAssignmentExpression(expr, {operator: '='})) {
    const left = expr.left;
    if (
      !types.isMemberExpression(left, {computed: false}) ||
      !types.isIdentifier(left.property, {name: '__esModule'}) ||
      !isTruthyConstant(expr.right)
    ) {
      return null;
    }
    const target = getExportsObjectKind(left.object);
    return target != null ? {key: left.property, target} : null;
  }
  return null;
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

function isExportsFreeze(node: BabelNode): boolean {
  if (
    !types.isCallExpression(node) ||
    !types.isMemberExpression(node.callee, {computed: false}) ||
    !types.isIdentifier(node.callee.object, {name: 'Object'})
  ) {
    return false;
  }
  const property = node.callee.property;
  return (
    ['freeze', 'seal', 'preventExtensions'].some(name =>
      types.isIdentifier(property, {name}),
    ) && node.arguments.some(arg => isExportsObject(arg))
  );
}

const VISITOR_KEYS: {readonly [type: string]: ReadonlyArray<string>} =
  types.VISITOR_KEYS;

// Visits every node in pre-order, as Babel's traversal does, until `visit`
// returns false. Cheaper than `traverse` when no scope information is needed.
function walk(site: Site, visit: (site: Site) => boolean): boolean {
  if (!visit(site)) {
    return false;
  }
  const node = site.node;
  for (const key of VISITOR_KEYS[node.type] ?? []) {
    // $FlowFixMe[invalid-computed-prop] Visitor keys name fields of this node type.
    const child: ?BabelNode | ReadonlyArray<?BabelNode> = node[key];
    if (Array.isArray(child)) {
      for (let i = 0; i < child.length; i++) {
        const element = child[i];
        if (
          element != null &&
          !walk({node: element, key: i, parentSite: site}, visit)
        ) {
          return false;
        }
      }
    } else if (
      child != null &&
      !walk({node: child, key, parentSite: site}, visit)
    ) {
      return false;
    }
  }
  return true;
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
 * otherwise only read or compared, the exports are never frozen, and each
 * `module.exports` reassignment is followed by a marker on `module.exports`,
 * either in a later top-level statement or later in the same sequence
 * expression. Writes under a computed key are assumed not to target
 * `__esModule`, as in Babel's and tsc's `export *`, which skip it.
 */
export function definesESModuleInterop(ast: BabelNodeFile): boolean {
  const body = ast.program.body;
  const statementMarkers = body.map(stmt =>
    types.isExpressionStatement(stmt) ? getMarkers(stmt.expression) : [],
  );
  if (!statementMarkers.some(markers => markers.length > 0)) {
    return false;
  }

  // Reassignments that a later marker on `module.exports` makes good.
  const initiallyFollowedByMarker = new Set<BabelNode>();
  let lastStatementIdx = -1;
  statementMarkers.forEach((markers, i) => {
    if (markers.some(marker => marker.target === 'module.exports')) {
      lastStatementIdx = i;
    }
  });
  for (let i = 0; i < lastStatementIdx; i++) {
    const stmt = body[i];
    if (types.isExpressionStatement(stmt)) {
      initiallyFollowedByMarker.add(stmt.expression);
    }
  }

  // Returns a visitor that returns false once the marker may not survive.
  // `isBound` says whether a name refers to a local binding at the site.
  const createVisitor = (
    isBound: (site: Site, name: string) => boolean,
  ): ((site: Site) => boolean) => {
    const followedByMarker = new Set(initiallyFollowedByMarker);
    const markerKeys = new Set<BabelNode>();
    return site => {
      const {node, key, parentSite} = site;
      const parent = parentSite?.node;
      switch (node.type) {
        case 'SequenceExpression': {
          const exprs = node.expressions;
          let laterMarker = false;
          for (let i = exprs.length - 1; i >= 0; i--) {
            if (laterMarker || followedByMarker.has(node)) {
              followedByMarker.add(exprs[i]);
            }
            laterMarker ||= getMarker(exprs[i])?.target === 'module.exports';
          }
          return true;
        }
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
        case 'Identifier':
          switch (node.name) {
            case '__esModule':
              // A read such as `e && e.__esModule` in Babel's interop helper
              return (
                markerKeys.has(node) ||
                (parentSite != null &&
                  isPropertyName(site) &&
                  !isWriteTarget(parentSite))
              );
            case 'exports':
              return (
                isPropertyName(site) ||
                isBound(site, 'exports') ||
                !isWriteTarget(site)
              );
            case 'module':
              return (
                isPropertyName(site) ||
                isBound(site, 'module') ||
                (key === 'object' &&
                  getExportsObjectKind(parent) === 'module.exports')
              );
            default:
              return true;
          }
        case 'MemberExpression':
          if (
            getExportsObjectKind(node) !== 'module.exports' ||
            isBound(site, 'module')
          ) {
            return true;
          }
          if (
            parent?.type === 'AssignmentExpression' &&
            parent.operator === '=' &&
            key === 'left'
          ) {
            return followedByMarker.has(parent);
          }
          return !isWriteTarget(site);
        default:
          return true;
      }
    };
  };

  // Most modules never bind these names, so first try without scopes.
  let needsScope = false;
  const visitWithoutScope = createVisitor(() => false);
  const keepsMarker = walk({node: ast, key: null, parentSite: null}, site => {
    const node = site.node;
    const parent = site.parentSite?.node;
    const grandparent = site.parentSite?.parentSite?.node;
    if (
      node.type === 'Identifier' &&
      SHADOWABLE_NAMES.has(node.name) &&
      parent != null &&
      types.isBinding(node, parent, grandparent ?? undefined)
    ) {
      needsScope = true;
      return false;
    }
    return visitWithoutScope(site);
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
        !visitWithScope(siteOf(path))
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
  // immediately invoked function's arguments are known.
  if (
    types.isFunction(node) &&
    node.params.length > 0 &&
    !(types.isCallExpression(parent) && path.key === 'callee')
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
