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
import type {NodePath} from '@babel/traverse';
import type {
  ArrayExpression,
  CallExpression,
  ExportAllDeclaration,
  ExportDefaultDeclaration,
  ExportNamedDeclaration,
  Expression,
  Identifier,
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

import template from '@babel/template';
import nullthrows from 'nullthrows';

export type Options = Readonly<{
  // With live bindings, whether to check that imports copied from a JSX
  // runtime are defined (see `JSX_RUNTIMES`).
  dev?: boolean,
  importDefault: string,
  importAll: string,
  // Give imports and exports ES module live bindings. The name of the function
  // that the module system passes to a module with live bindings, to re-export
  // from another module.
  linkExports?: string,
  // Whether the module system marks the exports of an ES module, as one built
  // for live bindings does for a module that is defined with the flag for it.
  // The module then doesn't define `__esModule` itself, and `out.isESModule`
  // says whether to define it with that flag.
  moduleSystemMarksESModule?: boolean,
  resolve: boolean,
  // With live bindings, `out.exportsOwnValues` says whether every export of an
  // ES module is a value that the module assigns to its exports itself, so
  // that none is an accessor or a re-export, and none changes once the module
  // has loaded. `out.mayReassignExports` says whether one may change then.
  out?: {
    isESModule: boolean,
    exportsOwnValues?: boolean,
    mayReassignExports?: boolean,
    ...
  },
}>;

type State = {
  exportAll: Array<{file: string, loc: ?SourceLocation, ...}>,
  exportDefault: Array<{local: string, loc: ?SourceLocation, ...}>,
  exportNamed: Array<{
    local: string,
    remote: string,
    loc: ?SourceLocation,
    ...
  }>,
  imports: Array<{node: Statement}>,
  // Names that are exported where another module is imported, which happens
  // with live bindings.
  reexported: Array<string>,
  deferredExports: Array<Statement>,
  // Whether the source refers to the module's `exports` or `module` itself,
  // e.g. to define an accessor.
  usesModuleObjects: boolean,
  // Whether the module may assign an export again after it has loaded.
  mayReassignExports: boolean,
  importDefault: Node,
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
 * Produces a Babel template that transforms an "import {x as y} from ..." into
 * "const y = require(...).x" call with the corresponding id in it.
 */
const importNamedTemplate = template.statement(`
  var LOCAL = require(FILE).REMOTE;
`);

const importNamedStringTemplate = template.statement(`
  var LOCAL = require(FILE)[REMOTE];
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
const exportAllTemplate = template.statements(`
  var REQUIRED = require(FILE);

  for (var KEY in REQUIRED) {
    if (KEY === "default" || KEY === "__esModule") continue;
    exports[KEY] = REQUIRED[KEY];
  }
`);

/**
 * Produces a "named export" or "default export" template to export a single
 * symbol.
 */
const exportTemplate = template.statement(`
  exports.REMOTE = LOCAL;
`);

/**
 * Exports an expression that is evaluated when the export is read.
 */
const exportDeferredTemplate = template.statement(`
  Object.defineProperty(exports, REMOTE, {
    enumerable: true,
    get: function () {
      return VALUE;
    },
  });
`);

/**
 * Flags the exported module as a transpiled ES module. Needs to be kept in 1:1
 * compatibility with Babel.
 */
const esModuleExportTemplate = template.statement(`
  Object.defineProperty(exports, '__esModule', {value: true});
`);

/**
 * With live bindings, imports from `react`, and of these exports of its JSX
 * runtimes, are copied when the importing module loads, as without live
 * bindings. They are CommonJS modules that assign each export once, and Node
 * also copies the named exports of a CommonJS module once it has run. A copy is
 * only undefined if its module is still loading, i.e. in a cycle. The runtimes
 * require nothing but `react`, which requires nothing.
 */
const JSX_RUNTIMES = new Set(['react/jsx-runtime', 'react/jsx-dev-runtime']);
const JSX_RUNTIME_EXPORTS = new Set(['Fragment', 'jsx', 'jsxDEV', 'jsxs']);

/**
 * Resolution template in case it is requested.
 */
const resolveTemplate = template.expression(`
  require.resolve(NODE)
`);

/**
 * Enforces the resolution of a path to a fully-qualified one, if set.
 */
function resolvePath<TNode extends Node>(
  node: TNode,
  resolve: boolean,
): Expression | TNode {
  if (!resolve) {
    return node;
  }

  return resolveTemplate({
    NODE: node,
  });
}

function getImportedName(node: Identifier | StringLiteral): string {
  return node.type === 'StringLiteral' ? node.value : node.name;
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

  /**
   * Evaluates 'm' where it's placed, giving its export `name`, or its namespace
   * if `name` is null.
   */
  function createDeferredImport(
    source: StringLiteral,
    name: ?string,
    loc: ?SourceLocation,
    state: State,
  ): Expression {
    const {importAll, importDefault, resolve} = state.opts;
    const callee =
      name == null ? importAll : name === 'default' ? importDefault : 'require';
    const call = t.callExpression(t.identifier(callee), [
      resolvePath(t.cloneNode(source, true, true), resolve),
    ]);
    // Resolve as the declaration, while source maps point to this use.
    // $FlowFixMe[prop-missing] Read by collectDependencies
    call.METRO_INLINE_REQUIRES_INIT_LOC = loc;
    // The declaration isn't optional, even if this use is in a try block.
    // $FlowFixMe[prop-missing] Read by collectDependencies
    call.METRO_DEFERRED_IMPORT = true;
    // With live bindings, `importDefault` returns an object to read the default
    // export from.
    return callee === 'require' ||
      (callee === importDefault && state.opts.linkExports != null)
      ? t.memberExpression(call, t.identifier(nullthrows(name)))
      : call;
  }

  function exportDeferred(
    remote: string,
    value: Expression,
    loc: ?SourceLocation,
    state: State,
  ): void {
    state.deferredExports.push(
      withLocation(
        exportDeferredTemplate({REMOTE: t.stringLiteral(remote), VALUE: value}),
        loc,
      ),
    );
  }

  /**
   * Lowers `import defer * as ns from 'm'` so that using `ns` evaluates 'm': each
   * reference becomes `importAll('m')`, and each export of `ns` a getter.
   */
  function lowerDeferredImport(
    path: NodePath<ImportDeclaration>,
    state: State,
  ): void {
    const {source, specifiers, loc} = path.node;
    const local = specifiers[0].local.name;
    const binding = nullthrows(path.scope.getBinding(local));

    if (binding.constantViolations.length > 0) {
      throw binding.constantViolations[0].buildCodeFrameError<$FlowFixMe>(
        `Cannot assign to the imported namespace "${local}"`,
      );
    }

    binding.referencePaths.forEach(reference => {
      const value = createDeferredImport(source, null, loc, state);
      const parent = nullthrows(reference.parentPath);
      if (parent.isExportSpecifier() || parent.isExportDefaultDeclaration()) {
        const {exported} = parent.node;
        const remote =
          exported?.type === 'StringLiteral' ? exported.value : exported?.name;
        exportDeferred(remote ?? 'default', value, parent.node.loc, state);
        parent.remove();
      } else {
        reference.replaceWith(value);
      }
    });

    path.remove();
  }

  /** Calls a runtime function with 'm' followed by the given arguments. */
  function callWithModule(
    callee: string,
    source: StringLiteral,
    state: State,
    ...args: Array<Expression>
  ): CallExpression {
    return t.callExpression(t.identifier(callee), [
      resolvePath(t.cloneNode(source), state.opts.resolve),
      ...args,
    ]);
  }

  /** Every export of a local binding, a default export as `default`. */
  function getLocalExports(
    state: State,
  ): Array<{local: string, remote: string, loc: ?SourceLocation, ...}> {
    return [
      ...state.exportNamed,
      ...state.exportDefault.map(e => ({...e, remote: 'default'})),
    ];
  }

  /**
   * Has the runtime re-export `names` ([exported, imported] pairs) from 'm',
   * or with no `names` all that `export *` does. Exports that can no longer
   * change are copied, and the rest forward to 'm'.
   */
  function createReexport(
    source: StringLiteral,
    names: ?ReadonlyArray<[string, string]>,
    loc: ?SourceLocation,
    state: State,
    linkExports: string,
  ): Statement {
    const args: Array<Expression> = [t.identifier('exports')];
    if (names != null) {
      args.push(...createNameArrays(names));
      names.forEach(([exported]) => state.reexported.push(exported));
    }
    return withLocation(
      t.expressionStatement(
        callWithModule(linkExports, source, state, ...args),
      ),
      loc,
    );
  }

  /**
   * Has the runtime define `names` ([exported, imported] pairs) as exports
   * that evaluate 'm' when one of them is first read, and then re-export them
   * from 'm' as `createReexport` does.
   */
  function exportDeferredFrom(
    source: StringLiteral,
    names: ReadonlyArray<[string, string]>,
    loc: ?SourceLocation,
    state: State,
    linkExports: string,
  ): void {
    const [exported, ...imported] = createNameArrays(names);
    state.deferredExports.push(
      withLocation(
        t.expressionStatement(
          callWithModule(
            linkExports,
            source,
            state,
            exported,
            t.identifier('exports'),
            ...imported,
          ),
        ),
        loc,
      ),
    );
  }

  /** The exported names, then the imported names if any differ. */
  function createNameArrays(
    names: ReadonlyArray<[string, string]>,
  ): Array<ArrayExpression> {
    const toArray = (index: 0 | 1) =>
      t.arrayExpression(names.map(name => t.stringLiteral(name[index])));
    return names.some(([exported, imported]) => exported !== imported)
      ? [toArray(0), toArray(1)]
      : [toArray(0)];
  }

  return {
    visitor: {
      ExportAllDeclaration(
        path: NodePath<ExportAllDeclaration>,
        state: State,
      ): void {
        const loc = path.node.loc;
        const file = path.node.source;

        state.exportAll.push({
          file: file.value,
          loc,
        });

        const linkExports = state.opts.linkExports;
        if (linkExports != null) {
          state.imports.push({
            node: createReexport(file, null, loc, state, linkExports),
          });
        } else {
          withLocation(
            exportAllTemplate({
              FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
              REQUIRED: path.scope.generateUidIdentifier(file.value),
              KEY: path.scope.generateUidIdentifier('key'),
            }),
            loc,
          ).forEach(node => state.imports.push({node}));
        }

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
              t.variableDeclaration('var', [
                t.variableDeclarator(id, declaration),
              ]),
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
        const linkExports = state.opts.linkExports;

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

        const specifiers = path.node.specifiers;
        if (specifiers) {
          const reexports: Array<[string, string]> = [];
          const deferredReexports: Array<[string, string]> = [];
          specifiers.forEach(s => {
            const remote = s.exported;

            if (
              remote.type === 'StringLiteral' ||
              // $FlowFixMe[invalid-compare] Babel's types omit string names here
              (s.type === 'ExportSpecifier' && s.local.type === 'StringLiteral')
            ) {
              // https://babeljs.io/docs/en/babel-plugin-syntax-module-string-names
              throw path.buildCodeFrameError<$FlowFixMe>(
                'Module string names are not supported',
              );
            }

            // $FlowFixMe[prop-missing] Set by parsers that support `export defer`
            if (path.node.phase === 'defer') {
              if (linkExports != null && s.type === 'ExportSpecifier') {
                deferredReexports.push([remote.name, s.local.name]);
                return;
              }
              const source = nullthrows(path.node.source);
              const name = s.type === 'ExportSpecifier' ? s.local.name : null;
              const value = createDeferredImport(source, name, loc, state);
              exportDeferred(remote.name, value, loc, state);
              return;
            }

            if (s.type === 'ExportNamespaceSpecifier') {
              const source = nullthrows(path.node.source);
              if (linkExports != null) {
                state.imports.push({
                  node: withLocation(
                    exportTemplate({
                      LOCAL: callWithModule(
                        state.opts.importAll,
                        source,
                        state,
                      ),
                      REMOTE: t.cloneNode(remote),
                    }),
                    loc,
                  ),
                });
                state.reexported.push(remote.name);
                return;
              }
              const temp = path.scope.generateUidIdentifier(remote.name);

              state.imports.push({
                node: withLocation(
                  importTemplate({
                    IMPORT: t.cloneNode(state.importAll),
                    FILE: resolvePath(t.cloneNode(source), state.opts.resolve),
                    LOCAL: temp,
                  }),
                  loc,
                ),
              });

              state.exportNamed.push({
                local: temp.name,
                remote: remote.name,
                loc,
              });
              return;
            }

            const local = s.local;

            if (path.node.source && linkExports != null) {
              // $FlowFixMe[incompatible-use] Not refined to `ExportSpecifier`, the one kind left here
              reexports.push([remote.name, local.name]);
            } else if (path.node.source) {
              // $FlowFixMe[incompatible-use]
              const temp = path.scope.generateUidIdentifier(local.name);

              // $FlowFixMe[incompatible-use]
              if (local.name === 'default') {
                state.imports.push({
                  node: withLocation(
                    importTemplate({
                      IMPORT: t.cloneNode(state.importDefault),
                      FILE: resolvePath(
                        t.cloneNode(nullthrows(path.node.source)),
                        state.opts.resolve,
                      ),
                      LOCAL: temp,
                    }),
                    loc,
                  ),
                });

                state.exportNamed.push({
                  local: temp.name,
                  remote: remote.name,
                  loc,
                });
              } else if (remote.name === 'default') {
                state.imports.push({
                  node: withLocation(
                    importNamedTemplate({
                      FILE: resolvePath(
                        t.cloneNode(nullthrows(path.node.source)),
                        state.opts.resolve,
                      ),
                      LOCAL: temp,
                      REMOTE: local,
                    }),
                    loc,
                  ),
                });

                state.exportDefault.push({local: temp.name, loc});
              } else {
                state.imports.push({
                  node: withLocation(
                    importNamedTemplate({
                      FILE: resolvePath(
                        t.cloneNode(nullthrows(path.node.source)),
                        state.opts.resolve,
                      ),
                      LOCAL: temp,
                      REMOTE: local,
                    }),
                    loc,
                  ),
                });

                state.exportNamed.push({
                  local: temp.name,
                  remote: remote.name,
                  loc,
                });
              }
            } else {
              if (remote.name === 'default') {
                // $FlowFixMe[incompatible-use]
                state.exportDefault.push({local: local.name, loc});
              } else {
                state.exportNamed.push({
                  // $FlowFixMe[incompatible-use]
                  local: local.name,
                  remote: remote.name,
                  loc,
                });
              }
            }
          });
          if (linkExports != null && reexports.length > 0) {
            state.imports.push({
              node: createReexport(
                nullthrows(path.node.source),
                reexports,
                loc,
                state,
                linkExports,
              ),
            });
          }
          if (linkExports != null && deferredReexports.length > 0) {
            exportDeferredFrom(
              nullthrows(path.node.source),
              deferredReexports,
              loc,
              state,
              linkExports,
            );
          }
        }

        path.remove();
      },

      ImportDeclaration(path: NodePath<ImportDeclaration>, state: State): void {
        if (path.node.importKind && path.node.importKind !== 'value') {
          return;
        }

        if (state.opts.linkExports != null) {
          // Lowered on exit, in this position among the imports, once every
          // use of the imported bindings is known.
          state.imports.push({node: path.node});
          return;
        }

        const file = path.node.source;
        const specifiers = path.node.specifiers;
        const loc = path.node.loc;

        if (!specifiers.length) {
          state.imports.push({
            node: withLocation(
              importSideEffectTemplate({
                FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
              }),
              loc,
            ),
          });
        } else {
          let sharedModuleImport;
          let sharedModuleVariableDeclaration = null;
          if (
            specifiers.filter(
              s =>
                s.type === 'ImportSpecifier' &&
                getImportedName(s.imported) !== 'default',
            ).length > 1
          ) {
            sharedModuleImport =
              path.scope.generateUidIdentifierBasedOnNode(file);
            sharedModuleVariableDeclaration = withLocation(
              t.variableDeclaration('var', [
                t.variableDeclarator(
                  t.cloneNode(sharedModuleImport),
                  t.callExpression(t.identifier('require'), [
                    resolvePath(t.cloneNode(file), state.opts.resolve),
                  ]),
                ),
              ]),
              loc,
            );
            state.imports.push({node: sharedModuleVariableDeclaration});
          }

          specifiers.forEach(s => {
            const local = s.local;

            switch (s.type) {
              case 'ImportNamespaceSpecifier':
                state.imports.push({
                  node: withLocation(
                    importTemplate({
                      IMPORT: t.cloneNode(state.importAll),
                      FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
                      LOCAL: t.cloneNode(local),
                    }),
                    loc,
                  ),
                });
                break;

              case 'ImportDefaultSpecifier':
                state.imports.push({
                  node: withLocation(
                    importTemplate({
                      IMPORT: t.cloneNode(state.importDefault),
                      FILE: resolvePath(t.cloneNode(file), state.opts.resolve),
                      LOCAL: t.cloneNode(local),
                    }),
                    loc,
                  ),
                });
                break;

              case 'ImportSpecifier':
                if (getImportedName(s.imported) === 'default') {
                  state.imports.push({
                    node: withLocation(
                      importTemplate({
                        IMPORT: t.cloneNode(state.importDefault),
                        FILE: resolvePath(
                          t.cloneNode(file),
                          state.opts.resolve,
                        ),
                        LOCAL: t.cloneNode(local),
                      }),
                      loc,
                    ),
                  });
                } else if (sharedModuleVariableDeclaration != null) {
                  sharedModuleVariableDeclaration.declarations.push(
                    withLocation(
                      t.variableDeclarator(
                        t.cloneNode(local),
                        t.memberExpression(
                          t.cloneNode(sharedModuleImport),
                          t.cloneNode(s.imported),
                          s.imported.type === 'StringLiteral',
                        ),
                      ),
                      loc,
                    ),
                  );
                } else {
                  state.imports.push({
                    node: withLocation(
                      (s.imported.type === 'StringLiteral'
                        ? importNamedStringTemplate
                        : importNamedTemplate)({
                        FILE: resolvePath(
                          t.cloneNode(file),
                          state.opts.resolve,
                        ),
                        LOCAL: t.cloneNode(local),
                        REMOTE: t.cloneNode(s.imported),
                      }),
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
          state.exportAll = [];
          state.exportDefault = [];
          state.exportNamed = [];

          state.imports = [];
          state.reexported = [];
          state.deferredExports = [];
          state.usesModuleObjects =
            path.scope.hasGlobal('exports') || path.scope.hasGlobal('module');
          state.mayReassignExports = false;
          state.importAll = t.identifier(state.opts.importAll);
          state.importDefault = t.identifier(state.opts.importDefault);

          // Rename declarations at module scope that might otherwise conflict
          // with arguments we inject into the module factory.
          // Note that it isn't necessary to rename importAll/importDefault
          // because Metro already uses generateUid to generate unused names.
          ['module', 'global', 'exports', 'require'].forEach(name =>
            path.scope.rename(name),
          );

          const deferredImports = path
            .get('body')
            .filter(statement =>
              statement.isImportDeclaration({phase: 'defer'}),
            );
          if (deferredImports.length > 0) {
            // The scope may be cached from an earlier transform of the same AST,
            // without the references that transform inserted, e.g. from JSX.
            path.scope.crawl();
            deferredImports.forEach(statement =>
              // $FlowFixMe[incompatible-type] Only import declarations remain
              lowerDeferredImport(statement, state),
            );
          }
        },

        exit(path: NodePath<Program>, state: State): void {
          const body = path.node.body;
          const linkExports = state.opts.linkExports;

          // A module with no imports or exports has nothing to lower or place,
          // and no need for its scope. Each `export *` adds an import.
          if (
            linkExports != null &&
            (state.imports.length > 0 ||
              state.exportNamed.length > 0 ||
              state.exportDefault.length > 0 ||
              state.deferredExports.length > 0)
          ) {
            // Import declarations are still in place. Move them to the top, in
            // order, with the statements that visitors generated, so that the
            // scope includes the names those statements declare.
            const imports = new Set(state.imports.map(e => e.node));
            body.splice(
              0,
              body.length,
              ...imports,
              ...body.filter(statement => !imports.has(statement)),
            );
            path.scope.crawl();
            lowerImports(path, state, linkExports);
            exportWhereDefined(path, state);
          } else {
            // state.imports = [node1, node2, node3, ...nodeN]
            state.imports.reverse().forEach((e: {node: Statement}) => {
              // import nodes are added to the top of the program body
              body.unshift(e.node);
            });
            exportAtEnd(body, state);
          }

          if (
            state.exportDefault.length ||
            state.exportAll.length ||
            state.exportNamed.length ||
            state.reexported.length ||
            state.deferredExports.length
          ) {
            if (state.opts.moduleSystemMarksESModule !== true) {
              body.unshift(esModuleExportTemplate());
            }
            if (state.opts.out) {
              state.opts.out.isESModule = true;
              state.opts.out.exportsOwnValues =
                linkExports != null &&
                state.exportAll.length === 0 &&
                state.reexported.length === 0 &&
                state.deferredExports.length === 0 &&
                !state.usesModuleObjects &&
                !state.mayReassignExports;
              state.opts.out.mayReassignExports = state.mayReassignExports;
            }
          } else if (state.opts.out) {
            state.opts.out.isESModule = false;
            state.opts.out.exportsOwnValues = false;
            state.opts.out.mayReassignExports = false;
          }
        },
      },
    },
  };

  function exportAtEnd(body: Array<Statement>, state: State): void {
    state.exportNamed.forEach(
      (e: {local: string, remote: string, loc: ?SourceLocation, ...}) => {
        body.push(
          withLocation(
            exportTemplate({
              LOCAL: t.identifier(e.local),
              REMOTE: t.identifier(e.remote),
            }),
            e.loc,
          ),
        );
      },
    );

    body.push(...state.deferredExports);

    state.exportDefault.forEach(
      (e: {local: string, loc: ?SourceLocation, ...}) => {
        body.push(
          withLocation(
            exportTemplate({
              LOCAL: t.identifier(e.local),
              REMOTE: t.identifier('default'),
            }),
            e.loc,
          ),
        );
      },
    );
  }

  /**
   * Replaces each use of an import with a read of the imported module's
   * exports, or of `importDefault(m)` for a default import, so that it sees the
   * binding's current value. An import that the module exports is re-exported
   * from its module instead, and a string-named import used as a JSX element
   * name is copied, because JSX has no computed member access. Imports from
   * React are copied too (see `JSX_RUNTIMES`).
   */
  function lowerImports(
    path: NodePath<Program>,
    state: State,
    linkExports: string,
  ): void {
    const {importAll, importDefault} = state.opts;
    const exportedAs = new Map<string, Array<string>>();
    getLocalExports(state).forEach(({local, remote}) => {
      const remotes = exportedAs.get(local) ?? [];
      remotes.push(remote);
      exportedAs.set(local, remotes);
    });
    const reexportedLocals = new Set<string>();
    const lowered = new Map<Node, Array<Statement>>();

    for (const {node} of state.imports) {
      if (node.type !== 'ImportDeclaration') {
        continue;
      }
      const {source, specifiers, loc} = node;
      const declarations: Array<Statement> = [];
      const reexports: Array<[string, string]> = [];
      const declare = (id: Identifier, init: Expression): void => {
        declarations.push(
          withLocation(
            t.variableDeclaration('var', [t.variableDeclarator(id, init)]),
            loc,
          ),
        );
      };
      const call = (callee: string) => callWithModule(callee, source, state);
      const isJSXRuntime = JSX_RUNTIMES.has(source.value);
      const copiesFromJSXRuntime: Array<Identifier> = [];
      const holders = new Map<string, Identifier>();
      const holderFor = (imported: string): Identifier => {
        const kind = imported === 'default' ? 'default' : 'named';
        let id = holders.get(kind);
        if (id == null) {
          id = path.scope.generateUidIdentifierBasedOnNode(source);
          declare(
            t.cloneNode(id),
            kind === 'default' ? call(importDefault) : call('require'),
          );
          holders.set(kind, id);
        }
        return id;
      };

      for (const specifier of specifiers) {
        const local = specifier.local.name;
        const binding = nullthrows(path.scope.getBinding(local));
        if (binding.constantViolations.length > 0) {
          throw binding.constantViolations[0].buildCodeFrameError<$FlowFixMe>(
            `Cannot assign to the import "${local}"`,
          );
        }
        if (specifier.type === 'ImportNamespaceSpecifier') {
          declare(t.identifier(local), call(importAll));
          continue;
        }
        const imported =
          specifier.type === 'ImportDefaultSpecifier'
            ? 'default'
            : specifier.imported.type === 'StringLiteral'
              ? specifier.imported.value
              : specifier.imported.name;
        exportedAs.get(local)?.forEach(remote => {
          reexports.push([remote, imported]);
          reexportedLocals.add(local);
        });
        if (binding.referencePaths.length === 0) {
          continue;
        }
        const id = holderFor(imported);
        // $FlowFixMe[extra-arg] Babel's types omit `reserved`, which allows `default`
        const isIdentifier = t.isValidIdentifier(imported, false);
        const read = () =>
          isIdentifier
            ? t.memberExpression(t.cloneNode(id), t.identifier(imported))
            : t.memberExpression(
                t.cloneNode(id),
                t.stringLiteral(imported),
                true,
              );
        if (source.value === 'react') {
          declare(t.identifier(local), read());
          continue;
        }
        if (isJSXRuntime && JSX_RUNTIME_EXPORTS.has(imported)) {
          declare(t.identifier(local), read());
          copiesFromJSXRuntime.push(t.identifier(local));
          continue;
        }
        if (
          !isIdentifier &&
          binding.referencePaths.some(reference => reference.isJSXIdentifier())
        ) {
          declare(t.identifier(local), read());
          continue;
        }
        binding.referencePaths.forEach(reference =>
          replaceImportReference(reference, read, id.name, imported),
        );
      }

      if (state.opts.dev === true && copiesFromJSXRuntime.length > 0) {
        declarations.push(
          withLocation(
            t.ifStatement(
              copiesFromJSXRuntime
                .map((id): Expression =>
                  t.binaryExpression('==', id, t.nullLiteral()),
                )
                .reduce((a, b) => t.logicalExpression('||', a, b)),
              t.throwStatement(
                t.newExpression(t.identifier('Error'), [
                  t.stringLiteral(
                    `Imports from '${source.value}' are undefined. With live ` +
                      'bindings, they are copied when this module loads, ' +
                      'so the runtime must not depend on this module.',
                  ),
                ]),
              ),
            ),
            loc,
          ),
        );
      }
      if (reexports.length > 0) {
        declarations.push(
          createReexport(source, reexports, loc, state, linkExports),
        );
      } else if (declarations.length === 0) {
        if (specifiers.length > 0) {
          // Declared, though unused, so that inline requires can remove the
          // import, as it does without live bindings.
          declare(
            path.scope.generateUidIdentifierBasedOnNode(source),
            call('require'),
          );
        } else {
          declarations.push(
            withLocation(t.expressionStatement(call('require')), loc),
          );
        }
      }
      t.inheritLeadingComments(declarations[0], node);
      lowered.set(node, declarations);
    }

    const body = path.node.body;
    body.splice(
      0,
      body.length,
      ...body.flatMap(statement => lowered.get(statement) ?? [statement]),
    );
    state.exportNamed = state.exportNamed.filter(
      e => !reexportedLocals.has(e.local),
    );
    state.exportDefault = state.exportDefault.filter(
      e => !reexportedLocals.has(e.local),
    );
  }

  function replaceImportReference(
    reference: NodePath<>,
    read: () => Expression,
    holder: string,
    imported: string,
  ): void {
    const parent = nullthrows(reference.parentPath);
    const {node} = parent;
    // Each read keeps the location, and so the name, of the reference.
    const {loc} = reference.node;
    if (reference.isJSXIdentifier()) {
      reference.replaceWith(
        withLocation(
          t.jsxMemberExpression(
            t.jsxIdentifier(holder),
            t.jsxIdentifier(imported),
          ),
          loc,
        ),
      );
    } else if (
      ((node.type === 'CallExpression' ||
        node.type === 'OptionalCallExpression') &&
        node.callee === reference.node) ||
      (node.type === 'TaggedTemplateExpression' && node.tag === reference.node)
    ) {
      // Called with an undefined `this`, as a function binding is.
      reference.replaceWith(
        t.sequenceExpression([t.numericLiteral(0), withLocation(read(), loc)]),
      );
    } else {
      reference.replaceWith(withLocation(read(), loc));
    }
  }

  /** An expression that assigns `value` to each of the exports `names`. */
  function assignToExports(
    names: ReadonlyArray<string>,
    value: Expression,
  ): Expression {
    return names.reduce<Expression>(
      (assigned, name) =>
        t.assignmentExpression(
          '=',
          t.memberExpression(t.identifier('exports'), t.identifier(name)),
          assigned,
        ),
      value,
    );
  }

  /**
   * Whether an assignment to an exported binding can assign its exports too:
   * any operator assigning the binding alone, where `exports` is the module's.
   * Destructuring, `for…in` and `for…of` heads and redeclarations don't, and
   * any one of them exports the binding through an accessor instead.
   */
  function canExportWhereAssigned(violation: NodePath<>): boolean {
    const {node} = violation;
    return (
      (node.type === 'UpdateExpression' ||
        (node.type === 'AssignmentExpression' &&
          node.left.type === 'Identifier')) &&
      violation.scope.getBinding('exports') == null
    );
  }

  /**
   * Has an assignment to `local` assign its exports `remotes` too, so that
   * `x = v` and `++x` become `exports.x = x = v` and `exports.x = ++x`.
   */
  function exportWhereAssigned(
    violation: NodePath<>,
    local: string,
    remotes: ReadonlyArray<string>,
  ): void {
    const {node} = violation;
    const assign = (value: Expression) =>
      withLocation(assignToExports(remotes, value), node.loc);
    if (node.type !== 'UpdateExpression' || node.prefix === true) {
      // $FlowFixMe[incompatible-type] Only assignments and updates get here
      violation.replaceWith(assign(node));
    } else if (violation.parent.type === 'ExpressionStatement') {
      violation.replaceWith(
        assign(t.updateExpression(node.operator, node.argument, true)),
      );
    } else {
      // `x++` whose value is used becomes `(_x = x++, exports.x = x, _x)`, with
      // `_x` declared in the module, as no code runs between its uses.
      const previous = violation.scope
        .getProgramParent()
        .generateDeclaredUidIdentifier(local);
      violation.replaceWith(
        t.sequenceExpression([
          t.assignmentExpression('=', t.cloneNode(previous), node),
          assign(t.identifier(local)),
          t.cloneNode(previous),
        ]),
      );
    }
  }

  /**
   * Exports each top-level binding as soon as it's defined, and again wherever
   * it's reassigned. Function declarations, and bindings exported through an
   * accessor, e.g. `export defer`, are exported before any import is evaluated.
   * With `export *`, explicit exports that aren't defined yet are declared
   * first, so that `export *` skips them.
   */
  function exportWhereDefined(path: NodePath<Program>, state: State): void {
    const body = path.node.body;
    const declarations = new Map<string, Statement>();
    for (const statement of body) {
      // An export follows its declaration, not a loop or a label of its name.
      if (!isDeclaration(statement)) {
        continue;
      }
      for (const name of Object.keys(t.getOuterBindingIdentifiers(statement))) {
        declarations.set(name, statement);
      }
    }

    const hoisted: Array<Statement> = [];
    const afterStatement = new Map<Node, Array<Statement>>();
    const atEnd: Array<Statement> = [];
    const definedLater: Array<string> = [...state.reexported];
    const reassigned = new Map<
      string,
      {readonly violations: ReadonlyArray<NodePath<>>, remotes: Array<string>},
    >();
    getLocalExports(state).forEach(({local, remote, loc}) => {
      const violations = path.scope.getBinding(local)?.constantViolations;
      if (violations != null && violations.length > 0) {
        // An assignment in a function or a class may run after the module has
        // loaded, and only the module's flags tell other modules not to copy
        // its exports then.
        const mayChangeAfterLoad = violations.some(
          violation =>
            violation.findParent(p => p.isFunction() || p.isClass()) != null,
        );
        if (
          !violations.every(canExportWhereAssigned) ||
          (mayChangeAfterLoad && state.opts.moduleSystemMarksESModule !== true)
        ) {
          exportDeferred(remote, t.identifier(local), loc, state);
          return;
        }
        if (mayChangeAfterLoad) {
          state.mayReassignExports = true;
        }
        const assigned = reassigned.get(local) ?? {violations, remotes: []};
        assigned.remotes.push(remote);
        reassigned.set(local, assigned);
      }
      const assignment = withLocation(
        exportTemplate({
          LOCAL: t.identifier(local),
          REMOTE: t.identifier(remote),
        }),
        loc,
      );
      const declaration = declarations.get(local);
      if (declaration?.type === 'FunctionDeclaration') {
        hoisted.push(assignment);
        return;
      }
      definedLater.push(remote);
      if (declaration == null) {
        atEnd.push(assignment);
      } else {
        const assignments = afterStatement.get(declaration) ?? [];
        assignments.push(assignment);
        afterStatement.set(declaration, assignments);
      }
    });

    reassigned.forEach(({violations, remotes}, local) =>
      violations.forEach(violation =>
        exportWhereAssigned(violation, local, remotes),
      ),
    );

    const declared: Array<Statement> = [];
    if (state.exportAll.length > 0 && definedLater.length > 0) {
      declared.push(
        t.expressionStatement(
          assignToExports(
            definedLater,
            t.unaryExpression('void', t.numericLiteral(0)),
          ),
        ),
      );
    }

    body.splice(
      0,
      body.length,
      ...declared,
      ...state.deferredExports,
      ...hoisted,
      ...body.flatMap(statement => [
        statement,
        ...(afterStatement.get(statement) ?? []),
      ]),
      ...atEnd,
    );
    // Later passes, e.g. constant folding, reuse this scope, which must
    // include the references that the exports and imports now make.
    path.scope.crawl();
  }
}
