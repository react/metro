/**
 * Portions Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

// Portions Copyright (c) 2015-present 650 Industries, Inc. (aka Expo), under MIT.

import type {PluginObj} from '@babel/core';
import type {NodePath, Scope} from '@babel/traverse';
import type {
  ExportAllDeclaration,
  ExportDefaultDeclaration,
  ExportNamedDeclaration,
  Expression,
  Identifier as BabelIdentifier,
  ImportDeclaration,
  Node,
  Program,
  SourceLocation,
  SourceLocation as BabelNodeSourceLocation,
  Statement,
  StringLiteral,
} from '@babel/types';
// Type only dependency. This is not a runtime dependency
// eslint-disable-next-line import/no-extraneous-dependencies
import typeof * as Types from '@babel/types';

import {exportAllBody} from './createExportAll';
import template from '@babel/template';
import nullthrows from 'nullthrows';

export type Options = Readonly<{
  importDefault: string,
  importAll: string,
  esmDefaultSources?: ReadonlyArray<string>,
  defaultOnlyStarSources?: ReadonlyArray<string>,
  immutableDefaultSources?: ReadonlyArray<string>,
  acyclicSources?: ?ReadonlyArray<string>,
  isAcyclic?: boolean,
  exportHelperName?: ?string,
  resolve: boolean | ((node: StringLiteral) => Expression),
  out?: {isESModule: boolean, ...},
}>;

type ImportModule = {
  id: BabelIdentifier,
  load: ?BabelIdentifier,
};

type State = {
  initializedSources: Set<string>,
  constantImports: Set<string>,
  hasEmptyStar: boolean,
  exportAll: ?BabelIdentifier,
  exportDefault: Array<{local: string, loc: ?SourceLocation, ...}>,
  exportNamed: Array<{
    local: string,
    remote: string,
    loc: ?SourceLocation,
    ...
  }>,
  imports: Array<{node: Statement}>,
  importedBindings: Map<string, Expression>,
  reexportOrigins: Map<string, {source: BabelIdentifier, name: string}>,
  namedImportModules: Map<ImportDeclaration, ImportModule>,
  namespaceLoads: Map<string, BabelIdentifier>,
  preserveImportLocals: boolean,
  readDefault: ?BabelIdentifier,
  importAll: Node,
  opts: Options,
  ...
};

/**
 * Produces a Babel template that transforms an "import * as x from ..." or an
 * "import x from ..." call into a "const x = importAll(...)" call with the
 * corresponding id in it.
 */
const importTemplate = template.statement(`
  var LOCAL = IMPORT(FILE);
`);

/**
 * During a cycle, a hoisted function or a re-export may be read before the
 * initializer returns. Re-enter Metro's module cache only on those early reads.
 */
const earlyImportTemplate = template.statements(`
  function LOAD() { return LOCAL || IMPORT(FILE); }
  var LOCAL = LOAD();
`);
const earlyNamespaceTemplate = template.statements(`
  function LOAD() { return LOCAL || (IMPORT.early ? IMPORT.early(FILE) : IMPORT(FILE)); }
  var LOCAL = IMPORT(FILE);
`);

// Metro's importDefault caches the value, and importAll would eagerly read
// unrelated CommonJS getters. Apply the same interop check at each live read.
const readDefaultTemplate = template.statement(`
  function READ(source) { return source && source.__esModule ? source.default : source; }
`);

const guardedGetterTemplate = template.expression(`
  function() {
    if (!READY) throw new ReferenceError("Cannot access export before initialization");
    return LOCAL;
  }
`);
const getterTemplate = template.expression('function() { return LOCAL; }');
const originTemplate = template.statement(`
  Object.getOwnPropertyDescriptor(exports, REMOTE).get.__metroBinding = [SOURCE, NAME];
`);

/**
 * Produces a Babel template that transforms an "import ..." into
 * "require(...)", which is considered a side-effect call.
 */
const importSideEffectTemplate = template.statement(`
  require(FILE);
`);

/**
 * Produces an "export all" template that traverses all exported symbols and
 * re-exposes them.
 */
// Keep the originating namespace on the forwarding getter. Comparing values
// would read uninitialized bindings and conflate distinct exports of equal value.
const exportAllTemplate = template.statements(`
  var AMBIGUOUS = Object.create(null);
  function EXPORT_ALL(source) {${exportAllBody}}
`);
const sharedExportAllTemplate = template.statement(`
  var EXPORT_ALL = global.HELPER.createExportAll(exports);
`);

/**
 * Produces a "named export" or "default export" template to export a single
 * symbol.
 */
const exportTemplate = template.statement(`
  Object.defineProperty(exports, REMOTE, {
    enumerable: true,
    get: GETTER
  });
`);

const exportHelperTemplate = template.statement(`
  function DEFINE(name, get) {
    Object.defineProperty(exports, name, {enumerable: true, get: get});
  }
`);
const exportCallTemplate = template.statement(`
  DEFINE(REMOTE, GETTER);
`);

/**
 * Flags the exported module as a transpiled ES module. Needs to be kept in 1:1
 * compatibility with Babel.
 */
const esModuleExportTemplate = template.statement(`
  Object.defineProperty(exports, '__esModule', {value: true});
`);

/**
 * Resolution template in case it is requested.
 */
const resolveTemplate = template.expression(`
  require.resolve(NODE)
`);

/**
 * Enforces the resolution of a path to a fully-qualified one, if set.
 */
function resolvePath(
  node: StringLiteral,
  resolve: Options['resolve'],
): Expression {
  if (typeof resolve === 'function') {
    return resolve(node);
  }
  if (!resolve) {
    return node;
  }

  return resolveTemplate({
    NODE: node,
  });
}

declare function withLocation<TNode extends Node>(
  node: TNode,
  loc: ?SourceLocation,
): TNode;

// eslint-disable-next-line no-redeclare
declare function withLocation<TNode extends Node>(
  node: ReadonlyArray<TNode>,
  loc: ?SourceLocation,
): Array<TNode>;

// eslint-disable-next-line no-redeclare
function withLocation(
  node: Node | ReadonlyArray<Node>,
  loc: ?BabelNodeSourceLocation,
): Array<Node> | Node {
  if (Array.isArray(node)) {
    return node.map(n => withLocation(n, loc));
  }
  if (!node.loc) {
    return {...node, loc};
  }
  return node;
}

export default function importExportPlugin({
  types: t,
}: {
  types: Types,
  ...
}): PluginObj<State> {
  const {isDeclaration, isVariableDeclaration} = t;

  function emitImport(
    state: State,
    source: StringLiteral,
    loc: ?SourceLocation,
    {id, load}: ImportModule,
    importer: Node = t.identifier('require'),
  ): void {
    const options = {
      IMPORT: t.cloneNode(importer),
      FILE: resolvePath(t.cloneNode(source), state.opts.resolve),
      LOCAL: t.cloneNode(id),
    };
    const nodes =
      load == null
        ? [importTemplate({...options})]
        : importer === state.importAll
          ? earlyNamespaceTemplate({...options, LOAD: load})
          : earlyImportTemplate({...options, LOAD: load});
    for (const node of nodes) {
      state.imports.push({node: withLocation(node, loc)});
    }
  }

  function readImport(
    scope: Scope,
    state: State,
    source: Expression,
    imported: BabelIdentifier | StringLiteral,
    file: StringLiteral,
  ): Expression {
    if (
      t.isIdentifier(imported, {name: 'default'}) &&
      !state.opts.esmDefaultSources?.includes(file.value)
    ) {
      state.readDefault ??= scope.generateUidIdentifier('readDefault');
      return t.callExpression(t.cloneNode(state.readDefault), [source]);
    }
    return t.memberExpression(
      source,
      t.cloneNode(imported),
      t.isStringLiteral(imported),
    );
  }

  function initializedBeforeReentry(
    state: State,
    source: StringLiteral,
  ): boolean {
    return (
      state.opts.isAcyclic === true ||
      state.initializedSources.has(source.value)
    );
  }

  function canCacheDefault(decl: ImportDeclaration, state: State): boolean {
    return (
      initializedBeforeReentry(state, decl.source) &&
      decl.specifiers.length === 1 &&
      (decl.specifiers[0].type === 'ImportDefaultSpecifier' ||
        (decl.specifiers[0].type === 'ImportSpecifier' &&
          t.isIdentifier(decl.specifiers[0].imported, {name: 'default'}))) &&
      state.opts.immutableDefaultSources?.includes(decl.source.value) === true
    );
  }

  function rewriteImports(path: NodePath<Program>, state: State): void {
    const declarations = path.node.body.filter(
      node => node.type === 'ImportDeclaration',
    );
    if (declarations.length === 0) {
      return;
    }
    path.scope.crawl();
    // Direct eval can read the original local names without an AST reference.
    state.preserveImportLocals = path.scope.hasGlobal('eval');
    for (const decl of declarations) {
      if (
        (decl.importKind && decl.importKind !== 'value') ||
        canCacheDefault(decl, state)
      ) {
        continue;
      }
      let namespace: ?ImportModule;
      for (const specifier of decl.specifiers) {
        if (specifier.type !== 'ImportNamespaceSpecifier') {
          namespace ??= {
            id: path.scope.generateUidIdentifierBasedOnNode(decl.source),
            load: null,
          } as ImportModule;
        }
        const binding = path.scope.getBinding(specifier.local.name);
        for (const reference of binding?.referencePaths ?? []) {
          const reexport = reference.parentPath?.isExportSpecifier() === true;
          const early =
            !initializedBeforeReentry(state, decl.source) &&
            (reexport ||
              reference.findParent(
                p => p.isFunctionDeclaration() && p.scope.parent === path.scope,
              ) != null);
          if (specifier.type === 'ImportNamespaceSpecifier') {
            if (early) {
              const local = specifier.local.name;
              const load =
                state.namespaceLoads.get(local) ??
                path.scope.generateUidIdentifier('load');
              state.namespaceLoads.set(local, load);
              const read = t.callExpression(t.cloneNode(load), []);
              if (reexport) {
                state.importedBindings.set(local, read);
              } else {
                reference.replaceWith(withLocation(read, reference.node.loc));
              }
            }
            continue;
          }
          const imported =
            specifier.type === 'ImportDefaultSpecifier'
              ? t.identifier('default')
              : specifier.imported;
          const module = nullthrows(namespace);
          let source: Expression = t.cloneNode(module.id);
          if (early) {
            // Avoid a loader closure for a single read. Keep the module-scope
            // loader if the read could capture a shadowed require or map.
            const file =
              state.opts.isAcyclic === false &&
              decl.specifiers.length === 1 &&
              binding?.referencePaths.length === 1 &&
              !reference.scope.getBinding('require')
                ? resolvePath(t.cloneNode(decl.source), state.opts.resolve)
                : null;
            if (
              t.isMemberExpression(file) &&
              t.isIdentifier(file.object) &&
              !reference.scope.getBinding(file.object.name)
            ) {
              source = t.logicalExpression(
                '||',
                source,
                t.callExpression(t.identifier('require'), [file]),
              );
            } else {
              module.load ??= path.scope.generateUidIdentifier('load');
              source = t.callExpression(
                t.cloneNode(nullthrows(module.load)),
                [],
              );
            }
          }
          const member = readImport(
            path.scope,
            state,
            source,
            imported,
            decl.source,
          );
          if (reexport) {
            state.importedBindings.set(specifier.local.name, member);
            state.reexportOrigins.set(specifier.local.name, {
              source: module.id,
              name: t.isIdentifier(imported) ? imported.name : imported.value,
            });
            continue;
          }
          const parent = reference.parent;
          // Calls to imported functions must not pick up a namespace receiver.
          const isCallee =
            ((parent.type === 'CallExpression' ||
              parent.type === 'OptionalCallExpression') &&
              parent.callee === reference.node) ||
            (parent.type === 'TaggedTemplateExpression' &&
              parent.tag === reference.node);
          reference.replaceWith(
            withLocation(
              isCallee && t.isMemberExpression(member)
                ? t.sequenceExpression([t.numericLiteral(0), member])
                : member,
              reference.node.loc,
            ),
          );
        }
      }
      if (namespace != null) {
        state.namedImportModules.set(decl, namespace);
      }
    }
  }

  return {
    visitor: {
      ExportAllDeclaration(
        path: NodePath<ExportAllDeclaration>,
        state: State,
      ): void {
        const loc = path.node.loc;
        const file = path.node.source;

        // `export *` never forwards default, but still evaluates its source
        // and creates an ESM namespace even if no names are forwarded.
        if (state.opts.defaultOnlyStarSources?.includes(file.value)) {
          state.hasEmptyStar = true;
          path.replaceWith(withLocation(t.importDeclaration([], file), loc));
          return;
        }
        state.exportAll ??= path.scope.generateUidIdentifier('exportAll');
        state.imports.push({
          node: withLocation(
            t.expressionStatement(
              t.callExpression(t.cloneNode(state.exportAll), [
                t.callExpression(t.identifier('require'), [
                  resolvePath(t.cloneNode(file), state.opts.resolve),
                ]),
              ]),
            ),
            loc,
          ),
        });

        path.remove();
      },

      ExportDefaultDeclaration(
        path: NodePath<ExportDefaultDeclaration>,
        state: State,
      ): void {
        const declaration = path.node.declaration;
        const loc = path.node.loc;

        if (isDeclaration(declaration)) {
          const id =
            declaration.id || path.scope.generateUidIdentifier('default');
          // $FlowFixMe[prop-missing] Flow error uncovered by typing Babel more strictly
          declaration.id = id;
          state.exportDefault.push({local: id.name, loc});
          path.insertBefore(withLocation(declaration, loc));
        } else {
          // The name of a function or class expression is only bound inside
          // it, so it must not become a module-scope binding.
          const id = path.scope.generateUidIdentifier('default');
          state.exportDefault.push({local: id.name, loc});
          path.insertBefore(
            withLocation(
              t.variableDeclaration(
                state.opts.isAcyclic === false ? 'const' : 'var',
                [t.variableDeclarator(id, declaration)],
              ),
              loc,
            ),
          );
        }

        path.remove();
      },

      ExportNamedDeclaration(
        path: NodePath<ExportNamedDeclaration>,
        state: State,
      ): void {
        if (path.node.exportKind && path.node.exportKind !== 'value') {
          return;
        }

        const declaration = path.node.declaration;
        const loc = path.node.loc;
        const specifiers = path.node.specifiers;

        if (path.node.source != null && specifiers?.length === 0) {
          path.replaceWith(
            withLocation(t.importDeclaration([], path.node.source), loc),
          );
          return;
        }

        if (declaration) {
          if (isVariableDeclaration(declaration)) {
            const bindings = t.getBindingIdentifiers(declaration);
            Object.keys(bindings).forEach(name => {
              state.exportNamed.push({local: name, remote: name, loc});
            });
          } else {
            const id = declaration.id || path.scope.generateUidIdentifier();
            const name = id.name;

            // $FlowFixMe[incompatible-type] Flow error uncovered by typing Babel more strictly
            // $FlowFixMe[prop-missing]
            declaration.id = id;
            // $FlowFixMe[incompatible-type]
            state.exportNamed.push({local: name, remote: name, loc});
          }

          path.insertBefore(declaration);
        }

        if (specifiers) {
          let reexportModule: ?ImportModule;
          specifiers.forEach(s => {
            const remote = s.exported;

            if (remote.type === 'StringLiteral') {
              // https://babeljs.io/docs/en/babel-plugin-syntax-module-string-names
              throw path.buildCodeFrameError<$FlowFixMe>(
                'Module string names are not supported',
              );
            }

            if (s.type === 'ExportNamespaceSpecifier') {
              const source = nullthrows(path.node.source);
              const temp = path.scope.generateUidIdentifier(remote.name);
              state.constantImports.add(temp.name);

              const load = initializedBeforeReentry(state, source)
                ? null
                : path.scope.generateUidIdentifier('load');
              emitImport(state, source, loc, {id: temp, load}, state.importAll);
              if (load != null) {
                state.importedBindings.set(
                  temp.name,
                  t.callExpression(t.cloneNode(load), []),
                );
              }

              state.exportNamed.push({
                local: temp.name,
                remote: remote.name,
                loc,
              });
              return;
            }

            const local = nullthrows(s.local);

            if (path.node.source) {
              const source = path.node.source;
              if (reexportModule == null) {
                reexportModule = {
                  id: path.scope.generateUidIdentifierBasedOnNode(source),
                  load: initializedBeforeReentry(state, source)
                    ? null
                    : path.scope.generateUidIdentifier('load'),
                };
                emitImport(state, source, loc, reexportModule);
              }
              const {id, load} = nullthrows(reexportModule);
              const temp = path.scope.generateUidIdentifier(local.name);
              state.reexportOrigins.set(temp.name, {
                source: id,
                name: local.name,
              });
              if (
                t.isIdentifier(local, {name: 'default'}) &&
                state.opts.immutableDefaultSources?.includes(source.value)
              ) {
                state.constantImports.add(temp.name);
              }
              state.importedBindings.set(
                temp.name,
                readImport(
                  path.scope,
                  state,
                  load == null
                    ? t.cloneNode(id)
                    : t.callExpression(t.cloneNode(load), []),
                  local,
                  source,
                ),
              );
              state.exportNamed.push({
                local: temp.name,
                remote: remote.name,
                loc,
              });
            } else {
              if (remote.name === 'default') {
                state.exportDefault.push({local: local.name, loc});
              } else {
                state.exportNamed.push({
                  local: local.name,
                  remote: remote.name,
                  loc,
                });
              }
            }
          });
        }

        path.remove();
      },

      ImportDeclaration(path: NodePath<ImportDeclaration>, state: State): void {
        if (path.node.importKind && path.node.importKind !== 'value') {
          return;
        }

        const file = path.node.source;
        const specifiers = path.node.specifiers;
        const loc = path.node.loc;

        if (canCacheDefault(path.node, state)) {
          state.constantImports.add(specifiers[0].local.name);
          state.imports.push({
            node: withLocation(
              importTemplate({
                IMPORT: t.identifier(state.opts.importDefault),
                FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
                LOCAL: t.cloneNode(specifiers[0].local),
              }),
              loc,
            ),
          });
        } else if (!specifiers.length) {
          state.imports.push({
            node: withLocation(
              importSideEffectTemplate({
                FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
              }),
              loc,
            ),
          });
        } else {
          const sharedModuleImport = state.namedImportModules.get(path.node);
          if (sharedModuleImport != null) {
            emitImport(state, file, loc, sharedModuleImport);
          }

          specifiers.forEach(s => {
            const local = s.local;

            switch (s.type) {
              case 'ImportNamespaceSpecifier':
                state.constantImports.add(local.name);
                emitImport(
                  state,
                  file,
                  loc,
                  {
                    id: local,
                    load: state.namespaceLoads.get(local.name) ?? null,
                  },
                  state.importAll,
                );
                break;

              case 'ImportDefaultSpecifier':
              case 'ImportSpecifier':
                if (state.preserveImportLocals) {
                  state.imports.push({
                    node: withLocation(
                      t.variableDeclaration('var', [
                        t.variableDeclarator(
                          t.cloneNode(local),
                          readImport(
                            path.scope,
                            state,
                            t.cloneNode(nullthrows(sharedModuleImport).id),
                            s.type === 'ImportDefaultSpecifier'
                              ? t.identifier('default')
                              : s.imported,
                            file,
                          ),
                        ),
                      ]),
                      loc,
                    ),
                  });
                }
                break;

              default:
                throw new TypeError('Unknown import type: ' + s.type);
            }
          });
        }

        path.remove();
      },

      Program: {
        enter(path: NodePath<Program>, state: State): void {
          state.constantImports = new Set();
          state.initializedSources = new Set();
          // Only the prefix before the first potentially cyclic dependency
          // has finished loading when a hoisted export can first be called.
          const acyclicSources = state.opts.acyclicSources;
          if (acyclicSources != null) {
            for (const node of path.node.body) {
              if (
                (node.type === 'ImportDeclaration' ||
                  node.type === 'ExportNamedDeclaration' ||
                  node.type === 'ExportAllDeclaration') &&
                node.source != null
              ) {
                if (!acyclicSources.includes(node.source.value)) {
                  break;
                }
                state.initializedSources.add(node.source.value);
              }
            }
          }
          state.exportAll = null;
          state.hasEmptyStar = false;
          state.exportDefault = [];
          state.exportNamed = [];

          state.imports = [];
          state.importedBindings = new Map();
          state.reexportOrigins = new Map();
          state.namedImportModules = new Map();
          state.namespaceLoads = new Map();
          state.preserveImportLocals = false;
          state.importAll = t.identifier(state.opts.importAll);
          state.readDefault = null;

          // Rename declarations at module scope that might otherwise conflict
          // with arguments we inject into the module factory.
          // Note that it isn't necessary to rename importAll/importDefault
          // because Metro already uses generateUid to generate unused names.
          if (state.opts.isAcyclic === false) {
            path.scope.rename('ReferenceError');
          }
          ['module', 'global', 'exports', 'require', 'Object'].forEach(name =>
            path.scope.rename(name),
          );
          rewriteImports(path, state);
        },

        exit(path: NodePath<Program>, state: State): void {
          const body = path.node.body;
          const exportHeaders: Array<Statement> = [];
          const afterImports: Array<Statement> = [];
          const getters: Array<{
            local: Expression,
            ready: ?BabelIdentifier,
            remote: string,
            loc: ?SourceLocation,
          }> = [];
          const after = new Map<Statement, Array<Statement>>();
          const explicit = [
            ...state.exportNamed,
            ...state.exportDefault.map(e => ({...e, remote: 'default'})),
          ];
          // crawl() forgets reserved UIDs for imports not yet in the body.
          // Allocate the remaining helper names while those UIDs are known.
          const exportHelper =
            explicit.length >= 3
              ? path.scope.generateUidIdentifier('export')
              : null;
          const ambiguous =
            state.exportAll != null && state.opts.exportHelperName == null
              ? path.scope.generateUidIdentifier('ambiguous')
              : null;
          // Hermes normally compiles lexical reads without TDZ checks. Track
          // initialization per declarator so even a later initializer that
          // re-enters the module sees the earlier bindings, including undefined.
          const initialized = new Map<Node, BabelIdentifier>();
          if (state.opts.isAcyclic === false && explicit.length) {
            for (const node of body) {
              if (t.isVariableDeclaration(node) && node.kind !== 'var') {
                for (const decl of node.declarations) {
                  initialized.set(
                    decl,
                    path.scope.generateUidIdentifier('ready'),
                  );
                }
              } else if (t.isClassDeclaration(node)) {
                initialized.set(
                  node,
                  path.scope.generateUidIdentifier('ready'),
                );
              }
            }
          }
          const guarded = new Set<Node>();
          if (explicit.length) {
            path.scope.crawl();
          }
          // Only a side-effect-free prefix before any dependencies can publish
          // lexical bindings late without losing their TDZ during re-entry.
          const early = new Set<Statement>();
          // A star can publish a conflicting property before the local initializer.
          const canPublishLate =
            state.opts.isAcyclic === true && state.exportAll == null;
          if (!canPublishLate && !state.imports.length && explicit.length) {
            for (const node of body) {
              if (t.isFunctionDeclaration(node)) continue;
              if (
                !t.isVariableDeclaration(node) ||
                !node.declarations.every(
                  d =>
                    t.isIdentifier(d.id) &&
                    (d.init == null || path.scope.isPure(d.init)),
                )
              )
                break;
              early.add(node);
            }
          }
          for (const {local, remote, loc} of explicit) {
            const imported = state.importedBindings.get(local);
            const origin = state.reexportOrigins.get(local);
            const binding = path.scope.getBinding(local);
            if (remote !== '__proto__' && !path.scope.hasGlobal('eval')) {
              const assign = (value: Expression) =>
                withLocation(
                  t.expressionStatement(
                    t.assignmentExpression(
                      '=',
                      t.memberExpression(
                        t.identifier('exports'),
                        t.identifier(remote),
                      ),
                      value,
                    ),
                  ),
                  loc,
                );
              if (
                canPublishLate &&
                state.constantImports.has(local) &&
                origin == null
              ) {
                afterImports.push(
                  assign(
                    imported == null
                      ? t.identifier(local)
                      : t.cloneNode(imported),
                  ),
                );
                continue;
              }
              // Function declarations are initialized before dependencies run.
              if (
                imported == null &&
                binding?.constant &&
                binding.path.isFunctionDeclaration()
              ) {
                exportHeaders.push(assign(t.identifier(local)));
                continue;
              }
              const declaration = binding?.path.parent;
              if (
                imported == null &&
                binding?.constant &&
                binding.path.isVariableDeclarator() &&
                t.isVariableDeclaration(declaration) &&
                declaration.declarations.length === 1 &&
                t.isIdentifier(declaration.declarations[0].id) &&
                binding.path.parentPath?.parentPath === path &&
                (canPublishLate ||
                  declaration.kind === 'var' ||
                  early.has(declaration))
              ) {
                // Even an uninitialized var must be visible to cyclic export *.
                if (!canPublishLate && !early.has(declaration)) {
                  exportHeaders.push(
                    assign(t.unaryExpression('void', t.numericLiteral(0))),
                  );
                }
                let updates = after.get(declaration);
                if (updates == null) {
                  updates = [];
                  after.set(declaration, updates);
                }
                updates.push(assign(t.identifier(local)));
                continue;
              }
            }
            const node = imported == null ? binding?.path.node : null;
            const ready = node == null ? null : initialized.get(node);
            if (node != null && ready != null) {
              guarded.add(node);
            }
            if (origin != null) {
              afterImports.push(
                originTemplate({
                  REMOTE: t.stringLiteral(remote),
                  SOURCE: t.cloneNode(origin.source),
                  NAME: t.stringLiteral(origin.name),
                }),
              );
            }
            getters.push({
              local:
                imported == null ? t.identifier(local) : t.cloneNode(imported),
              ready,
              remote,
              loc,
            });
          }
          if (guarded.size) {
            for (const node of body) {
              if (t.isVariableDeclaration(node)) {
                node.declarations = node.declarations.flatMap(decl =>
                  guarded.has(decl)
                    ? [
                        decl,
                        t.variableDeclarator(
                          nullthrows(initialized.get(decl)),
                          t.booleanLiteral(true),
                        ),
                      ]
                    : [decl],
                );
              } else if (t.isClassDeclaration(node) && guarded.has(node)) {
                after.set(node, [
                  t.variableDeclaration('var', [
                    t.variableDeclarator(
                      nullthrows(initialized.get(node)),
                      t.booleanLiteral(true),
                    ),
                  ]),
                ]);
              }
            }
          }
          // Amortize the descriptor boilerplate in larger modules.
          const shared = state.opts.exportHelperName;
          const define =
            shared == null && getters.length >= 3 ? exportHelper : null;
          const publish = (args: Array<Expression>) =>
            t.expressionStatement(
              t.callExpression(
                t.memberExpression(
                  t.identifier('global'),
                  t.identifier(nullthrows(shared)),
                ),
                [t.identifier('exports'), ...args],
              ),
            );
          if (define != null) {
            exportHeaders.push(exportHelperTemplate({DEFINE: define}));
          }
          for (const {local, ready, remote, loc} of getters) {
            const name = t.stringLiteral(remote);
            const getter =
              ready == null
                ? getterTemplate({LOCAL: local})
                : guardedGetterTemplate({
                    LOCAL: local,
                    READY: t.cloneNode(ready),
                  });
            exportHeaders.push(
              withLocation(
                shared != null
                  ? publish([name, getter])
                  : define == null
                    ? exportTemplate({GETTER: getter, REMOTE: name})
                    : exportCallTemplate({
                        DEFINE: t.cloneNode(define),
                        GETTER: getter,
                        REMOTE: name,
                      }),
                loc,
              ),
            );
          }
          if (after.size) {
            path.node.body = body.flatMap(node => [
              node,
              ...(after.get(node) ?? []),
            ]);
          }
          path.node.body.unshift(
            ...state.imports.map(e => e.node),
            ...afterImports,
          );
          if (state.readDefault != null) {
            path.node.body.unshift(
              shared == null
                ? readDefaultTemplate({READ: state.readDefault})
                : t.variableDeclaration('var', [
                    t.variableDeclarator(
                      state.readDefault,
                      t.memberExpression(
                        t.memberExpression(
                          t.identifier('global'),
                          t.identifier(shared),
                        ),
                        t.identifier('readDefault'),
                      ),
                    ),
                  ]),
            );
          }

          if (
            state.exportDefault.length ||
            state.hasEmptyStar ||
            state.exportAll != null ||
            state.exportNamed.length
          ) {
            if (state.exportAll != null) {
              if (shared == null) {
                exportHeaders.push(
                  ...exportAllTemplate({
                    EXPORT_ALL: state.exportAll,
                    AMBIGUOUS: nullthrows(ambiguous),
                  }),
                );
              } else {
                exportHeaders.push(
                  sharedExportAllTemplate({
                    EXPORT_ALL: state.exportAll,
                    HELPER: t.identifier(shared),
                  }),
                );
              }
            }
            path.node.body.unshift(
              shared != null ? publish([]) : esModuleExportTemplate(),
              ...exportHeaders,
            );
            if (state.opts.out) {
              state.opts.out.isESModule = true;
            }
          } else if (state.opts.out) {
            state.opts.out.isESModule = false;
          }
          // Subsequent Program.exit plugins (notably constant folding) must
          // see references introduced by the synthesized statements.
          if (explicit.length || state.imports.length) {
            path.scope.crawl();
          }
        },
      },
    },
  };
}
