/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 */

import type {
  AllowOptionalDependencies,
  AsyncDependencyType,
} from '../../DeltaBundler/types';
import type {ReadonlySourceLocation} from '../../shared/types';
import type {NodePath} from '@babel/traverse';
import type {
  ArgumentPlaceholder,
  CallExpression,
  Expression,
  File,
  Identifier,
  Node,
  Program,
  SpreadElement,
  StringLiteral,
} from '@babel/types';

import {traverse} from '@babel/core';
import generate from '@babel/generator';
import template from '@babel/template';
import * as types from '@babel/types';
import {isImport, isProgram} from '@babel/types';
import invariant from 'invariant';
import crypto from 'node:crypto';
import nullthrows from 'nullthrows';

type ImportDependencyOptions = Readonly<{
  asyncType: AsyncDependencyType,
  isESMImport: boolean,
}>;

export type Dependency = Readonly<{
  data: DependencyData,
  name: string,
}>;

// TODO: Convert to a Flow enum
export type ContextMode = 'sync' | 'eager' | 'lazy' | 'lazy-once';

type ContextFilter = Readonly<{pattern: string, flags: string}>;

export type RequireContextParams = Readonly<{
  /* Should search for files recursively. Optional, default `true` when `require.context` is used */
  recursive: boolean,
  /* Filename filter pattern for use in `require.context`. Optional, default `.*` (any file) when `require.context` is used */
  filter: Readonly<ContextFilter>,
  /** Mode for resolving dynamic dependencies. Defaults to `sync` */
  mode: ContextMode,
}>;

export type ImportBinding =
  | {type: 'unused'}
  | {type: 'default', onlyUsedBy?: ReadonlyArray<string>}
  | {
      type: 'named',
      name: string,
      as?: string,
      onlyUsedBy?: ReadonlyArray<string>,
    }
  | {type: 'namespace'}
  | {type: 'sideEffectOnly'};

export type ReexportBinding =
  | {type: 'reExportNamed', name: string, as: string}
  | {type: 'reExportAll'}
  | {type: 'reExportNamespace', as: string};

type DependencyData = Readonly<{
  // A locally unique key for this dependency within the current module.
  key: string,
  // If null, then the dependency is synchronous.
  // (ex. `require('foo')`)
  asyncType: AsyncDependencyType | null,
  // If true, the dependency is declared using an ESM import, e.g.
  // "import x from 'y'" or "await import('z')". A resolver should typically
  // use this to assert either "import" or "require" for conditional exports
  // and subpath imports.
  isESMImport: boolean,
  isOptional?: boolean,
  locs: ReadonlyArray<ReadonlySourceLocation>,
  /** Context for requiring a collection of modules. */
  contextParams?: RequireContextParams,
  /** Import bindings from ImportDeclaration (tree shaking). */
  importBindings?: ReadonlyArray<ImportBinding>,
  /** Re-export bindings from export-from declarations (tree shaking). */
  reexportBindings?: ReadonlyArray<ReexportBinding>,
}>;

export type MutableInternalDependency = {
  ...DependencyData,
  locs: Array<ReadonlySourceLocation>,
  importBindings: Array<ImportBinding>,
  reexportBindings: Array<ReexportBinding>,
  index: number,
  name: string,
};

export type InternalDependency = Readonly<MutableInternalDependency>;

export type State = {
  analyzeImportUsage: boolean,
  asyncRequireModulePathStringLiteral: ?StringLiteral,
  dependencyCalls: Set<string>,
  dependencyRegistry: DependencyRegistry,
  dependencyTransformer: DependencyTransformer,
  dynamicRequires: DynamicRequiresBehavior,
  dependencyMapIdentifier: ?Identifier,
  keepRequireNames: boolean,
  allowOptionalDependencies: AllowOptionalDependencies,
  /** Enable `require.context` statements which can be used to import multiple files in a directory. */
  unstable_allowRequireContext: boolean,
  unstable_isESMImportAtSource: ?(location: ReadonlySourceLocation) => boolean,
};

export type Options = Readonly<{
  analyzeImportUsage?: boolean,
  asyncRequireModulePath: string,
  dependencyMapName: ?string,
  dynamicRequires: DynamicRequiresBehavior,
  inlineableCalls: ReadonlyArray<string>,
  keepRequireNames: boolean,
  allowOptionalDependencies: AllowOptionalDependencies,
  dependencyTransformer?: DependencyTransformer,
  /** Enable `require.context` statements which can be used to import multiple files in a directory. */
  unstable_allowRequireContext: boolean,
  unstable_isESMImportAtSource?: ?(location: ReadonlySourceLocation) => boolean,
}>;

export type CollectedDependencies = Readonly<{
  hasOnlyESMExports?: boolean,
  hasImmutableDefault?: boolean,
  ast: File,
  dependencyMapName: string,
  dependencies: ReadonlyArray<Dependency>,
}>;

export interface DependencyTransformer {
  transformSyncRequire(
    path: NodePath<CallExpression>,
    dependency: InternalDependency,
    state: State,
  ): void;
  transformImportCall(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void;
  transformImportMaybeSyncCall(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void;
  transformPrefetch(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void;
  transformIllegalDynamicRequire(path: NodePath<>, state: State): void;
}

export type DynamicRequiresBehavior = 'throwAtRuntime' | 'reject';

/**
 * Transform all the calls to `require()` and `import()` in a file into ID-
 * independent code, and return the list of dependencies. For example, a call
 * like `require('Foo')` could be transformed to `require(_depMap[3], 'Foo')`
 * where `_depMap` is provided by the outer scope. As such, we don't need to
 * know the actual module ID.
 *
 * The second argument is only provided for debugging purposes.
 */
export default function collectDependencies(
  ast: File,
  options: Options,
): CollectedDependencies {
  const visited = new WeakSet<CallExpression>();
  let hasOnlyESMExports;
  let hasImmutableDefault;

  const state: State = {
    analyzeImportUsage: options.analyzeImportUsage === true,
    asyncRequireModulePathStringLiteral: null,
    dependencyCalls: new Set(),
    dependencyRegistry: new DependencyRegistry(),
    dependencyTransformer:
      options.dependencyTransformer ?? DefaultDependencyTransformer,
    dependencyMapIdentifier: null,
    dynamicRequires: options.dynamicRequires,
    keepRequireNames: options.keepRequireNames,
    allowOptionalDependencies: options.allowOptionalDependencies,
    unstable_allowRequireContext: options.unstable_allowRequireContext,
    unstable_isESMImportAtSource: options.unstable_isESMImportAtSource ?? null,
  };

  const visitor = {
    CallExpression(path: NodePath<CallExpression>, state: State): void {
      if (visited.has(path.node)) {
        return;
      }

      const callee = path.node.callee;
      const name = callee.type === 'Identifier' ? callee.name : null;

      if (isImport(callee)) {
        processImportCall(path, state, {
          asyncType: 'async',
          isESMImport: true,
        });
        return;
      }

      if (name === '__prefetchImport' && !path.scope.getBinding(name)) {
        processImportCall(path, state, {
          asyncType: 'prefetch',
          isESMImport: true,
        });
        return;
      }

      // Match `require.context`
      if (
        // Feature gate, defaults to `false`.
        state.unstable_allowRequireContext &&
        callee.type === 'MemberExpression' &&
        // `require`
        callee.object.type === 'Identifier' &&
        callee.object.name === 'require' &&
        // `context`
        callee.property.type === 'Identifier' &&
        callee.property.name === 'context' &&
        !callee.computed &&
        // Ensure `require` refers to the global and not something else.
        !path.scope.getBinding('require')
      ) {
        processRequireContextCall(path, state);
        visited.add(path.node);
        return;
      }

      // Match `require.resolveWeak`
      if (
        callee.type === 'MemberExpression' &&
        // `require`
        callee.object.type === 'Identifier' &&
        callee.object.name === 'require' &&
        // `resolveWeak`
        callee.property.type === 'Identifier' &&
        callee.property.name === 'resolveWeak' &&
        !callee.computed &&
        // Ensure `require` refers to the global and not something else.
        !path.scope.getBinding('require')
      ) {
        processResolveWeakCall(path, state);
        visited.add(path.node);
        return;
      }

      // Match `require.unstable_importMaybeSync`
      if (
        callee.type === 'MemberExpression' &&
        // `require`
        callee.object.type === 'Identifier' &&
        callee.object.name === 'require' &&
        // `unstable_importMaybeSync`
        callee.property.type === 'Identifier' &&
        callee.property.name === 'unstable_importMaybeSync' &&
        !callee.computed &&
        // Ensure `require` refers to the global and not something else.
        !path.scope.getBinding('require')
      ) {
        processImportCall(path, state, {
          asyncType: 'maybeSync',
          // Treat require.unstable_importMaybeSync as an ESM import, like its
          // async "await import()" counterpart. Subject to change while
          // unstable_.
          isESMImport: true,
        });
        visited.add(path.node);
        return;
      }

      // The generated namespace loader also needs the same dependency slot
      // when it reads an import during cyclic initialization.
      const dependencyCall =
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property.type === 'Identifier' &&
        callee.property.name === 'early' &&
        callee.object.type === 'Identifier' &&
        callee.object.name !== 'require'
          ? callee.object.name
          : name;
      if (
        dependencyCall != null &&
        state.dependencyCalls.has(dependencyCall) &&
        !path.scope.getBinding(dependencyCall)
      ) {
        processRequireCall(path, state);
        visited.add(path.node);
      }
    },

    ImportDeclaration: collectImports,
    ExportNamedDeclaration: collectImports,
    ExportAllDeclaration: collectImports,

    Program(path: NodePath<Program>, state: State) {
      if (state.analyzeImportUsage) {
        // Earlier transforms can replace references without updating bindings.
        path.scope.crawl();
        hasOnlyESMExports =
          !path.scope.hasGlobal('exports') &&
          !path.scope.hasGlobal('module') &&
          !path.scope.hasGlobal('eval');
        if (hasOnlyESMExports) {
          hasImmutableDefault = hasConstantDefaultExport(path);
        }
        if (path.scope.hasGlobal('eval')) {
          state.analyzeImportUsage = false;
        }
      }
      state.asyncRequireModulePathStringLiteral = types.stringLiteral(
        options.asyncRequireModulePath,
      );

      if (options.dependencyMapName != null) {
        state.dependencyMapIdentifier = types.identifier(
          options.dependencyMapName,
        );
      } else {
        state.dependencyMapIdentifier =
          path.scope.generateUidIdentifier('dependencyMap');
      }

      state.dependencyCalls = new Set(['require', ...options.inlineableCalls]);
    },
  };

  traverse(ast, visitor, null, state);

  const collectedDependencies = state.dependencyRegistry.getDependencies();
  // Compute the list of dependencies.
  const dependencies = new Array<Dependency>(collectedDependencies.length);

  for (const {
    index,
    name,
    importBindings,
    reexportBindings,
    ...dependencyData
  } of collectedDependencies) {
    const data: {
      key: string,
      asyncType: AsyncDependencyType | null,
      isESMImport: boolean,
      isOptional?: boolean,
      locs: ReadonlyArray<ReadonlySourceLocation>,
      contextParams?: RequireContextParams,
      importBindings?: ReadonlyArray<ImportBinding>,
      reexportBindings?: ReadonlyArray<ReexportBinding>,
    } = {...dependencyData};
    // Only attach binding arrays when non-empty (tree-shaking metadata)
    if (importBindings.length > 0) {
      data.importBindings = importBindings;
    }
    if (reexportBindings.length > 0) {
      data.reexportBindings = reexportBindings;
    }
    dependencies[index] = {
      name,
      data,
    };
  }

  return {
    ast,
    dependencies,
    dependencyMapName: nullthrows(state.dependencyMapIdentifier).name,
    ...(hasOnlyESMExports == null
      ? {}
      : {hasOnlyESMExports, hasImmutableDefault}),
  };
}

function hasConstantDefaultExport(path: NodePath<Program>): boolean {
  for (const node of path.node.body) {
    if (node.type === 'ExportDefaultDeclaration') {
      const decl = node.declaration;
      // Expressions export their value once, not a live local binding.
      return (
        (decl.type !== 'FunctionDeclaration' &&
          decl.type !== 'ClassDeclaration') ||
        decl.id == null ||
        path.scope.getBinding(decl.id.name)?.constant === true
      );
    }
    if (node.type === 'ExportNamedDeclaration' && node.source == null) {
      for (const spec of node.specifiers ?? []) {
        if (
          spec.type === 'ExportSpecifier' &&
          types.isIdentifier(spec.exported, {name: 'default'})
        ) {
          const binding = path.scope.getBinding(spec.local.name);
          // An import cannot be assigned here, but its provider can change it.
          return binding?.constant === true && binding.kind !== 'module';
        }
      }
    }
  }
  return false;
}

/** Extract args passed to the `require.context` method. */
function getRequireContextArgs(
  path: NodePath<CallExpression>,
): [string, RequireContextParams] {
  const args = path.get('arguments');

  let directory: string;
  if (!Array.isArray(args) || args.length < 1) {
    throw new InvalidRequireCallError(path);
  } else {
    const result = args[0].evaluate();
    if (result.confident && typeof result.value === 'string') {
      directory = result.value;
    } else {
      throw new InvalidRequireCallError(
        result.deopt ?? args[0],
        'First argument of `require.context` should be a string denoting the directory to require.',
      );
    }
  }

  // Default to requiring through all directories.
  let recursive: boolean = true;
  if (args.length > 1) {
    const result = args[1].evaluate();
    if (result.confident && typeof result.value === 'boolean') {
      recursive = result.value;
    } else if (!(result.confident && typeof result.value === 'undefined')) {
      throw new InvalidRequireCallError(
        result.deopt ?? args[1],
        'Second argument of `require.context` should be an optional boolean indicating if files should be imported recursively or not.',
      );
    }
  }

  // Default to all files.
  let filter: ContextFilter = {pattern: '.*', flags: ''};
  if (args.length > 2) {
    // evaluate() to check for undefined (because it's technically a scope lookup)
    // but check the AST for the regex literal, since evaluate() doesn't do regex.
    const result = args[2].evaluate();
    const argNode = args[2].node;
    if (argNode.type === 'RegExpLiteral') {
      // TODO: Handle `new RegExp(...)` -- `argNode.type === 'NewExpression'`
      filter = {
        pattern: argNode.pattern,
        flags: argNode.flags || '',
      };
    } else if (!(result.confident && typeof result.value === 'undefined')) {
      throw new InvalidRequireCallError(
        args[2],
        `Third argument of \`require.context\` should be an optional RegExp pattern matching all of the files to import, instead found node of type: ${argNode.type}.`,
      );
    }
  }

  // Default to `sync`.
  let mode: ContextMode = 'sync';
  if (args.length > 3) {
    const result = args[3].evaluate();
    if (result.confident && typeof result.value === 'string') {
      mode = getContextMode(args[3], result.value);
    } else if (!(result.confident && typeof result.value === 'undefined')) {
      throw new InvalidRequireCallError(
        result.deopt ?? args[3],
        'Fourth argument of `require.context` should be an optional string "mode" denoting how the modules will be resolved.',
      );
    }
  }

  if (args.length > 4) {
    throw new InvalidRequireCallError(
      path,
      `Too many arguments provided to \`require.context\` call. Expected 4, got: ${args.length}`,
    );
  }

  return [
    directory,
    {
      recursive,
      filter,
      mode,
    },
  ];
}

function getContextMode(path: NodePath<>, mode: string): ContextMode {
  if (
    mode === 'sync' ||
    mode === 'eager' ||
    mode === 'lazy' ||
    mode === 'lazy-once'
  ) {
    return mode;
  }
  throw new InvalidRequireCallError(
    path,
    `require.context "${mode}" mode is not supported. Expected one of: sync, eager, lazy, lazy-once`,
  );
}

function processRequireContextCall(
  path: NodePath<CallExpression>,
  state: State,
): void {
  const [directory, contextParams] = getRequireContextArgs(path);
  const transformer = state.dependencyTransformer;
  const dep = registerDependency(
    state,
    {
      // We basically want to "import" every file in a folder and then filter them out with the given `filter` RegExp.
      name: directory,
      // Capture the matching context
      contextParams,
      asyncType: null,
      isESMImport: false,
      optional: isOptionalDependency(directory, path, state),
    },
    path,
  );

  // require() the generated module representing this context
  path.get('callee').replaceWith(types.identifier('require'));
  transformer.transformSyncRequire(path, dep, state);
}

function processResolveWeakCall(
  path: NodePath<CallExpression>,
  state: State,
): void {
  const name = getModuleNameFromCallArgs(path);

  if (name == null) {
    throw new InvalidRequireCallError(path);
  }

  const dependency = registerDependency(
    state,
    {
      name,
      asyncType: 'weak',
      isESMImport: false,
      optional: isOptionalDependency(name, path, state),
    },
    path,
  );

  path.replaceWith(
    makeResolveWeakTemplate({
      MODULE_ID: createModuleIDExpression(dependency, state),
    }),
  );
}

function getNamespaceReads(
  references: ReadonlyArray<NodePath<>>,
): ?Set<string> {
  const names = new Set<string>();
  for (const reference of references) {
    const member = reference.parentPath;
    if (
      member == null ||
      member.node.type !== 'MemberExpression' ||
      member.node.object !== reference.node
    ) {
      return null;
    }
    const parent = member.parent;
    // Calling a method can expose the entire namespace via `this`.
    if (
      ((parent.type === 'CallExpression' ||
        parent.type === 'OptionalCallExpression') &&
        parent.callee === member.node) ||
      (parent.type === 'TaggedTemplateExpression' && parent.tag === member.node)
    ) {
      return null;
    }
    const {computed, property} = member.node;
    if (!computed && property.type === 'Identifier') {
      names.add(property.name);
    } else if (computed && property.type === 'StringLiteral') {
      names.add(property.value);
    } else {
      return null;
    }
  }
  return names;
}

// Only defer demand for functions that stripUnusedExports can remove in full.
function getExportedFunctionOwners(
  references: ReadonlyArray<NodePath<>>,
): ?ReadonlyArray<string> {
  const owners = new Set<string>();
  for (const reference of references) {
    const fn = reference.getFunctionParent();
    if (
      fn?.node.type !== 'FunctionDeclaration' ||
      fn.node.id == null ||
      fn.parentPath?.node.type !== 'ExportNamedDeclaration'
    ) {
      return null;
    }
    const name = fn.node.id.name;
    const binding = fn.parentPath.scope.getBinding(name);
    if (
      binding == null ||
      !binding.constant ||
      binding.referencePaths.some(ref => ref.node !== fn.parent)
    ) {
      return null;
    }
    owners.add(name);
  }
  return [...owners];
}

function collectImports(path: NodePath<>, state: State): void {
  if (path.node.source) {
    invariant(
      path.node.source.type === 'StringLiteral',
      `Expected import source to be a string. Maybe you're using 'createImportExpressions', which is not currently supported.
See: https://github.com/react/metro/pull/1343`,
    );

    const name = path.node.source.value;
    const importBindings: Array<ImportBinding> = [];
    const reexportBindings: Array<ReexportBinding> = [];

    if (path.isImportDeclaration()) {
      const specifierNodes = path.node.specifiers ?? [];
      // Skip type-only imports (Flow/TypeScript) — no runtime dependency
      if (
        path.node.importKind === 'type' ||
        path.node.importKind === 'typeof'
      ) {
        return;
      }
      // Filter out inline type specifiers: import { type T, value } from 'x'
      const specifiers = specifierNodes.filter(
        spec =>
          spec.type !== 'ImportSpecifier' ||
          (spec.importKind !== 'type' && spec.importKind !== 'typeof'),
      );
      // If ALL specifiers were type-only, skip the entire dependency
      if (specifierNodes.length > 0 && specifiers.length === 0) {
        return;
      }
      if (specifiers.length === 0) {
        importBindings.push({type: 'sideEffectOnly'});
      }
      for (const spec of specifiers) {
        const binding =
          state.analyzeImportUsage && spec.local != null
            ? path.scope.getBinding(spec.local.name)
            : null;
        let owners;
        if (binding != null && binding.constant) {
          if (!binding.referenced) {
            importBindings.push({type: 'unused'});
            continue;
          }
          if (spec.type === 'ImportNamespaceSpecifier') {
            const names = getNamespaceReads(binding.referencePaths);
            if (names != null) {
              for (const name of names) {
                importBindings.push({type: 'named', name});
              }
              continue;
            }
          } else {
            owners = getExportedFunctionOwners(binding.referencePaths);
          }
        }
        const condition = owners?.length ? {onlyUsedBy: owners} : {};
        if (spec.type === 'ImportDefaultSpecifier') {
          importBindings.push({type: 'default', ...condition});
        } else if (spec.type === 'ImportNamespaceSpecifier') {
          importBindings.push({type: 'namespace'});
        } else if (spec.type === 'ImportSpecifier') {
          const imported =
            spec.imported.type === 'StringLiteral'
              ? spec.imported.value
              : spec.imported.name;
          if (imported === 'default') {
            importBindings.push({type: 'default', ...condition});
          } else if (imported !== spec.local.name) {
            importBindings.push({
              type: 'named',
              name: imported,
              as: spec.local.name,
              ...condition,
            });
          } else {
            importBindings.push({type: 'named', name: imported, ...condition});
          }
        }
      }
    } else if (path.isExportAllDeclaration()) {
      // Skip type-only: `export type * from 'x'` (TypeScript 5.0+)
      if (path.node.exportKind === 'type') {
        return;
      }
      if (path.node.exported != null) {
        // export * as ns from 'x' (ES2020)
        const exportedName =
          path.node.exported.type === 'StringLiteral'
            ? path.node.exported.value
            : path.node.exported.name;
        reexportBindings.push({type: 'reExportNamespace', as: exportedName});
      } else {
        reexportBindings.push({type: 'reExportAll'});
      }
    } else if (path.isExportNamedDeclaration()) {
      const specifiers = path.node.specifiers ?? [];
      // Skip type-only re-exports
      if (path.node.exportKind === 'type') {
        return;
      }
      // `export {} from 'x'` — side-effect import (forces module evaluation)
      if (specifiers.length === 0) {
        importBindings.push({type: 'sideEffectOnly'});
      }
      for (const spec of specifiers) {
        if (spec.type === 'ExportNamespaceSpecifier') {
          const as = spec.exported.name;
          reexportBindings.push({type: 'reExportNamespace', as});
          continue;
        }
        if (spec.type !== 'ExportSpecifier') {
          continue;
        }
        const exported =
          spec.exported.type === 'StringLiteral'
            ? spec.exported.value
            : spec.exported.name;
        const local = spec.local.name;
        reexportBindings.push({
          type: 'reExportNamed',
          name: local,
          as: exported,
        });
      }
    }

    registerDependency(
      state,
      {
        name,
        asyncType: null,
        isESMImport: true,
        optional: false,
        importBindings: importBindings.length > 0 ? importBindings : undefined,
        reexportBindings:
          reexportBindings.length > 0 ? reexportBindings : undefined,
      },
      path,
    );
  }
}

function processImportCall(
  path: NodePath<CallExpression>,
  state: State,
  options: ImportDependencyOptions,
): void {
  const name = getModuleNameFromCallArgs(path);

  if (name == null) {
    throw new InvalidRequireCallError(path);
  }

  const dep = registerDependency(
    state,
    {
      name,
      asyncType: options.asyncType,
      isESMImport: options.isESMImport,
      optional: isOptionalDependency(name, path, state),
    },
    path,
  );

  const transformer = state.dependencyTransformer;

  switch (options.asyncType) {
    case 'async':
      transformer.transformImportCall(path, dep, state);
      break;
    case 'maybeSync':
      transformer.transformImportMaybeSyncCall(path, dep, state);
      break;
    case 'prefetch':
      transformer.transformPrefetch(path, dep, state);
      break;
    case 'weak':
      throw new Error('Unreachable');
    default:
      options.asyncType as empty;
      throw new Error('Unreachable');
  }
}

function processRequireCall(
  path: NodePath<CallExpression>,
  state: State,
): void {
  const name = getModuleNameFromCallArgs(path);

  const transformer = state.dependencyTransformer;

  if (name == null) {
    if (state.dynamicRequires === 'reject') {
      throw new InvalidRequireCallError(path);
    }

    transformer.transformIllegalDynamicRequire(path, state);
    return;
  }

  let isESMImport = false;
  if (state.unstable_isESMImportAtSource) {
    const isImport = state.unstable_isESMImportAtSource;
    const loc = getNearestLocFromPath(path);
    if (loc) {
      isESMImport = isImport(loc);
    }
  }

  const dep = registerDependency(
    state,
    {
      name,
      asyncType: null,
      isESMImport,
      optional: isOptionalDependency(name, path, state),
    },
    path,
  );

  transformer.transformSyncRequire(path, dep, state);
}

function getNearestLocFromPath(path: NodePath<>): ?ReadonlySourceLocation {
  let current: ?(NodePath<> | NodePath<Node>) = path;
  while (
    current &&
    !current.node.loc &&
    // $FlowFixMe[prop-missing] METRO_INLINE_REQUIRES_INIT_LOC is Metro-specific and not typed
    !current.node.METRO_INLINE_REQUIRES_INIT_LOC
  ) {
    current = current.parentPath;
  }
  // Do not use the location of the `Program` node
  if (current && isProgram(current.node)) {
    current = null;
  }
  return (
    // $FlowFixMe[prop-missing] METRO_INLINE_REQUIRES_INIT_LOC is Metro-specific and not typed
    current?.node.METRO_INLINE_REQUIRES_INIT_LOC ?? current?.node.loc
  );
}

export type ImportQualifier = Readonly<{
  name: string,
  asyncType: AsyncDependencyType | null,
  isESMImport: boolean,
  optional: boolean,
  contextParams?: RequireContextParams,
  importBindings?: ReadonlyArray<ImportBinding>,
  reexportBindings?: ReadonlyArray<ReexportBinding>,
}>;

function registerDependency(
  state: State,
  qualifier: ImportQualifier,
  path: NodePath<>,
): InternalDependency {
  const dependency = state.dependencyRegistry.registerDependency(qualifier);
  const loc = getNearestLocFromPath(path);
  if (loc != null) {
    dependency.locs.push(loc);
  }

  return dependency;
}

function isOptionalDependency(
  name: string,
  path: NodePath<>,
  state: State,
): boolean {
  const {allowOptionalDependencies} = state;

  // The async require module is a 'built-in'. Resolving should never fail -> treat it as non-optional.
  if (name === state.asyncRequireModulePathStringLiteral?.value) {
    return false;
  }

  const isExcluded = () =>
    Array.isArray(allowOptionalDependencies.exclude) &&
    allowOptionalDependencies.exclude.includes(name);

  if (!allowOptionalDependencies || isExcluded()) {
    return false;
  }

  // Treat dynamic imports as optional when a rejection handler is attached
  // close to the import call, e.g.
  //   import('x').catch(handler)
  //   import('x').then(handler, onReject)
  //   import('x').then(...).catch(handler)
  if (isInPromiseChainWithRejectionHandler(path)) {
    return true;
  }

  // Valid statement stack for single-level try-block: expressionStatement -> blockStatement -> tryStatement
  let sCount = 0;
  let p: ?(NodePath<> | NodePath<Node>) = path;
  while (p && sCount < 3) {
    if (p.isStatement()) {
      if (p.node.type === 'BlockStatement') {
        // A single-level should have the tryStatement immediately followed BlockStatement
        // with the key 'block' to distinguish from the finally block, which has key = 'finalizer'
        return (
          p.parentPath != null &&
          p.parentPath.node.type === 'TryStatement' &&
          p.key === 'block'
        );
      }
      sCount += 1;
    }
    p = p.parentPath;
  }

  return false;
}

// Walk up a chain of `.then(...)` / `.catch(...)` member calls starting from
// `path` (typically an `import()` CallExpression) and return true if any
// chained call provides a rejection handler — either `.catch(handler)` or
// `.then(_, handler)`. The chain must be unbroken: as soon as the parent is
// not a member call applied to the previous expression, we stop. This keeps
// the heuristic local to the import, matching the behaviour of the
// try/catch heuristic above.
function isInPromiseChainWithRejectionHandler(path: NodePath<>): boolean {
  let current: NodePath<> = path;
  while (current.parentPath != null) {
    const member = current.parentPath;
    if (
      member.node.type !== 'MemberExpression' ||
      member.node.object !== current.node ||
      member.node.computed ||
      member.node.property.type !== 'Identifier' ||
      member.parentPath == null
    ) {
      return false;
    }
    const call = member.parentPath;
    if (
      call.node.type !== 'CallExpression' ||
      call.node.callee !== member.node
    ) {
      return false;
    }
    const propertyName = member.node.property.name;
    const args = call.node.arguments;
    if (
      propertyName === 'catch' &&
      args.length >= 1 &&
      isNonNullishCallbackArg(args[0])
    ) {
      return true;
    }
    if (
      propertyName === 'then' &&
      args.length >= 2 &&
      isNonNullishCallbackArg(args[1])
    ) {
      return true;
    }
    current = call;
  }
  return false;
}

function isNonNullishCallbackArg(arg: Node): boolean {
  if (arg.type === 'NullLiteral') {
    return false;
  }
  if (arg.type === 'Identifier' && arg.name === 'undefined') {
    return false;
  }
  return true;
}

function getModuleNameFromCallArgs(path: NodePath<CallExpression>): ?string {
  const args = path.get('arguments');
  if (!Array.isArray(args) || args.length !== 1) {
    throw new InvalidRequireCallError(path);
  }

  const result = args[0].evaluate();

  if (result.confident && typeof result.value === 'string') {
    return result.value;
  }

  return null;
}

collectDependencies.getModuleNameFromCallArgs = getModuleNameFromCallArgs;

class InvalidRequireCallError extends Error {
  constructor({node}: NodePath<>, message?: string) {
    const line = node.loc && node.loc.start && node.loc.start.line;

    super(
      [
        `Invalid call at line ${line || '<unknown>'}: ${generate(node).code}`,
        message,
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
}

collectDependencies.InvalidRequireCallError = InvalidRequireCallError;

/**
 * Produces a Babel template that will throw at runtime when the require call
 * is reached. This makes dynamic require errors catchable by libraries that
 * want to use them.
 */
const dynamicRequireErrorTemplate = template.expression(`
  (function(line) {
    throw new Error(
      'Dynamic require defined at line ' + line + '; not supported by Metro',
    );
  })(LINE)
`);

/**
 * Produces a Babel template that transforms an "import(...)" call into a
 * "require(...)" call to the asyncRequire specified.
 */
const makeAsyncRequireTemplate = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH)(MODULE_ID, DEPENDENCY_MAP.paths)
`);

const makeAsyncRequireTemplateWithName = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH)(MODULE_ID, DEPENDENCY_MAP.paths, MODULE_NAME)
`);

const makeAsyncPrefetchTemplate = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH).prefetch(MODULE_ID, DEPENDENCY_MAP.paths)
`);

const makeAsyncPrefetchTemplateWithName = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH).prefetch(MODULE_ID, DEPENDENCY_MAP.paths, MODULE_NAME)
`);

const makeAsyncImportMaybeSyncTemplate = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH).unstable_importMaybeSync(MODULE_ID, DEPENDENCY_MAP.paths)
`);

const makeAsyncImportMaybeSyncTemplateWithName = template.expression(`
  require(ASYNC_REQUIRE_MODULE_PATH).unstable_importMaybeSync(MODULE_ID, DEPENDENCY_MAP.paths, MODULE_NAME)
`);

const makeResolveWeakTemplate = template.expression(`
  MODULE_ID
`);

const DefaultDependencyTransformer: DependencyTransformer = {
  transformSyncRequire(
    path: NodePath<CallExpression>,
    dependency: InternalDependency,
    state: State,
  ): void {
    const moduleIDExpression = createModuleIDExpression(dependency, state);
    path.node.arguments = [moduleIDExpression] as Array<
      Expression | SpreadElement | ArgumentPlaceholder,
    >;
    // Always add the debug name argument last
    if (state.keepRequireNames) {
      path.node.arguments.push(
        types.stringLiteral(getDebugName(dependency.name)),
      );
    }
  },

  transformImportCall(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void {
    const makeNode = state.keepRequireNames
      ? makeAsyncRequireTemplateWithName
      : makeAsyncRequireTemplate;
    const opts = {
      ASYNC_REQUIRE_MODULE_PATH: nullthrows(
        state.asyncRequireModulePathStringLiteral,
      ),
      MODULE_ID: createModuleIDExpression(dependency, state),
      DEPENDENCY_MAP: nullthrows(state.dependencyMapIdentifier),
      ...(state.keepRequireNames
        ? {MODULE_NAME: createModuleNameLiteral(dependency)}
        : null),
    };
    /* $FlowFixMe[incompatible-type] Natural Inference rollout. See
     * https://fburl.com/gdoc/y8dn025u */
    path.replaceWith(makeNode(opts));
  },

  transformImportMaybeSyncCall(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void {
    const makeNode = state.keepRequireNames
      ? makeAsyncImportMaybeSyncTemplateWithName
      : makeAsyncImportMaybeSyncTemplate;
    const opts = {
      ASYNC_REQUIRE_MODULE_PATH: nullthrows(
        state.asyncRequireModulePathStringLiteral,
      ),
      MODULE_ID: createModuleIDExpression(dependency, state),
      DEPENDENCY_MAP: nullthrows(state.dependencyMapIdentifier),
      ...(state.keepRequireNames
        ? {MODULE_NAME: createModuleNameLiteral(dependency)}
        : null),
    };
    /* $FlowFixMe[incompatible-type] Natural Inference rollout. See
     * https://fburl.com/gdoc/y8dn025u */
    path.replaceWith(makeNode(opts));
  },

  transformPrefetch(
    path: NodePath<>,
    dependency: InternalDependency,
    state: State,
  ): void {
    const makeNode = state.keepRequireNames
      ? makeAsyncPrefetchTemplateWithName
      : makeAsyncPrefetchTemplate;
    const opts = {
      ASYNC_REQUIRE_MODULE_PATH: nullthrows(
        state.asyncRequireModulePathStringLiteral,
      ),
      MODULE_ID: createModuleIDExpression(dependency, state),
      DEPENDENCY_MAP: nullthrows(state.dependencyMapIdentifier),
      ...(state.keepRequireNames
        ? {MODULE_NAME: createModuleNameLiteral(dependency)}
        : null),
    };
    /* $FlowFixMe[incompatible-type] Natural Inference rollout. See
     * https://fburl.com/gdoc/y8dn025u */
    path.replaceWith(makeNode(opts));
  },

  transformIllegalDynamicRequire(path: NodePath<>, state: State): void {
    path.replaceWith(
      dynamicRequireErrorTemplate({
        LINE: types.numericLiteral(path.node.loc?.start.line ?? 0),
      }),
    );
  },
};

function createModuleIDExpression(
  dependency: InternalDependency,
  state: State,
): Expression {
  return types.memberExpression(
    nullthrows(state.dependencyMapIdentifier),
    types.numericLiteral(dependency.index),
    true,
  );
}

function createModuleNameLiteral(dependency: InternalDependency) {
  return types.stringLiteral(getDebugName(dependency.name));
}

const INLINE_MODULE_PREFIX = 'metro:inline';

/**
 * The name shown beside a dependency in development output. An inline module
 * specifier carries a whole module in its payload, so only its header is kept.
 */
function getDebugName(name: string): string {
  if (
    name.length > INLINE_MODULE_PREFIX.length &&
    name.slice(0, INLINE_MODULE_PREFIX.length).toLowerCase() ===
      INLINE_MODULE_PREFIX
  ) {
    const commaIndex = name.indexOf(',');
    if (commaIndex !== -1) {
      return name.slice(0, commaIndex + 1) + '...';
    }
  }
  return name;
}

/**
 * Given an import qualifier, return a key used to register the dependency.
 * Attributes can be appended to distinguish various combinations that would
 * otherwise be considered the same dependency edge.
 *
 * For example, the following dependencies would collapse into a single edge
 * if they simply utilized the `name` property:
 *
 * ```
 * require('./foo');
 * import foo from './foo'
 * await import('./foo')
 * require.context('./foo');
 * require.context('./foo', true, /something/);
 * require.context('./foo', false, /something/);
 * require.context('./foo', false, /something/, 'lazy');
 * ```
 *
 * This method should be utilized by `registerDependency`.
 */
function getKeyForDependency(qualifier: ImportQualifier): string {
  const {asyncType, contextParams, isESMImport, name} = qualifier;

  let key = [name, isESMImport ? 'import' : 'require'].join('\0');
  if (asyncType != null) {
    key += '\0' + asyncType;
  }

  // Add extra qualifiers when using `require.context` to prevent collisions.
  if (contextParams) {
    // NOTE(EvanBacon): Keep this synchronized with `RequireContextParams`, if any other properties are added
    // then this key algorithm should be updated to account for those properties.
    // Example: `./directory__true__/foobar/m__lazy`
    key += [
      '',
      'context',
      String(contextParams.recursive),
      String(contextParams.filter.pattern),
      String(contextParams.filter.flags),
      contextParams.mode,
      // Join together and append to the name:
    ].join('\0');
  }
  return key;
}

class DependencyRegistry {
  _dependencies: Map<string, InternalDependency> = new Map();

  registerDependency(qualifier: ImportQualifier): InternalDependency {
    const key = getKeyForDependency(qualifier);
    let dependency: ?InternalDependency = this._dependencies.get(key);

    if (dependency == null) {
      const newDependency: MutableInternalDependency = {
        name: qualifier.name,
        asyncType: qualifier.asyncType,
        isESMImport: qualifier.isESMImport,
        locs: [],
        importBindings: qualifier.importBindings
          ? [...qualifier.importBindings]
          : [],
        reexportBindings: qualifier.reexportBindings
          ? [...qualifier.reexportBindings]
          : [],
        index: this._dependencies.size,
        key: crypto.createHash('sha1').update(key).digest('base64'),
      };

      if (qualifier.optional) {
        newDependency.isOptional = true;
      }
      if (qualifier.contextParams) {
        newDependency.contextParams = qualifier.contextParams;
      }

      dependency = newDependency;
    } else {
      // Merge bindings when the same module is imported multiple times
      // (e.g., `import { x } from 'B'` and `export { y } from 'B'`)
      const mergedImportBindings = qualifier.importBindings?.length
        ? [...dependency.importBindings, ...qualifier.importBindings]
        : dependency.importBindings;
      const mergedReexportBindings = qualifier.reexportBindings?.length
        ? [...dependency.reexportBindings, ...qualifier.reexportBindings]
        : dependency.reexportBindings;

      let updated: MutableInternalDependency = {
        ...dependency,
        importBindings: mergedImportBindings,
        reexportBindings: mergedReexportBindings,
      };
      if (dependency.isOptional && !qualifier.optional) {
        // A previously optionally required dependency was required non-optionally.
        // Mark it non optional for the whole module
        updated = {...updated, isOptional: false};
      }
      dependency = updated;
    }

    this._dependencies.set(key, dependency);

    return dependency;
  }

  getDependencies(): Array<InternalDependency> {
    return Array.from(this._dependencies.values());
  }
}
