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

import type {
  MixedOutput,
  Module,
  ReadonlyJsonData,
  ResolvedDependency,
} from '../../types';
import type {JsOutput} from 'metro-transform-worker';

import {isResolvedDependency} from '../../../lib/isResolvedDependency';
import {
  VIRTUAL_MODULE_URL_PARAM,
  getModuleDisplayPath,
  getModuleSourcePath,
  isVirtualModulePath,
} from '../../../lib/modulePath';
import {normalizePathSeparatorsToPosix} from '../../../lib/pathUtils';
import {MODULE_ID_PLACEHOLDER} from '../../../lib/reservedString';
import invariant from 'invariant';
import * as jscSafeUrl from 'jsc-safe-url';
import {addParamsToDefineCall} from 'metro-transform-plugins';
import path from 'node:path';

// The flags that a module is defined with under `unstable_liveBindings`, as
// the fourth argument of `__d`. The module system (`require.js` in
// `metro-runtime`) can't import them, so it has the same values as literals,
// and it keeps bit 0 (1) for itself.
export const MODULE_FLAGS = {
  // Bit 1: The module system marks the module's exports as an ES module's
  // before the module runs.
  IS_MARKED_ES_MODULE: 2,
};

export type Options = Readonly<{
  createModuleId: (absolutePath: string) => number | string,
  dev: boolean,
  includeAsyncPaths: boolean,
  // The platform the bundle is built for, set on async bundle URLs so that the
  // server builds each split bundle for the same platform.
  platform?: ?string,
  projectRoot: string,
  serverRoot: string,
  sourceUrl: ?string,
  // When set (and `unstable_inlineDependencyMap` is true), resolved module IDs are
  // inlined into each module body in place of `<dependencyMapReservedName>[i]`
  // references, instead of being appended as a dependency-map array argument.
  dependencyMapReservedName?: ?string,
  unstable_inlineDependencyMap?: boolean,
  // Whether the modules were transformed with `unstable_liveBindings`, as
  // `transformOptions` of their graph has it. Each module is then defined with
  // its flags after the dependency map: `__d(factory, id, deps, flags)`. In
  // development the flags are always written, before the verbose name, which
  // needs this option. Flags of 0 are otherwise left out.
  unstable_liveBindings?: boolean,
  // Whether the dependency at a path is known to be an ES module whose
  // `require` always returns the same object. When set, with inlined module
  // IDs, default imports of those modules skip the `importDefault` helper in
  // each module whose output has `unstable_liveDefaultImportCallName` (see
  // `inlineESModuleDefaultImports`), and Hermes caches the first result of
  // each `require`. So this must return false for a module with
  // `unstable_mayReplaceRequiredExports` in its output, unless that is
  // `'during-its-requires'`, and the module and every module that it depends
  // on, however indirectly, have `unstable_loadRunsOnlyRequires` and none of
  // those depends on it.
  unstable_isKnownESModule?: (absolutePath: string) => boolean,
  // Overrides how the value stored in the `__d(...)` `paths` object for an
  // async dependency is computed. Called once per async dependency, only after
  // `isResolvedDependency` has narrowed the dep. Default builds a `.bundle?`
  // URL from `sourceUrl` + `serverRoot` (see `getDefaultAsyncDependencyPath`).
  // The returned value is treated as opaque by the serializer and forwarded to
  // `__loadBundleAsync` at runtime; the shape is a contract between the
  // customSerializer and the on-device runtime. It must be JSON-serializable
  // since it is embedded into the bundle via `JSON.stringify`.
  // Returning nullish omits the value from `paths`.
  unstable_getAsyncDependencyPath?: (
    dependency: ResolvedDependency,
    options: Options,
  ) => ?ReadonlyJsonData,
  ...
}>;

export function wrapModule(module: Module<>, options: Options): string {
  const output = getJsOutput(module);

  if (output.type.startsWith('js/script')) {
    return output.data.code;
  }

  let code = inlineModuleIdPlaceholder(
    output.data.code,
    options.createModuleId(module.path),
  );

  const liveDefaultImportCallName =
    output.data.unstable_liveDefaultImportCallName;
  const isKnownESModule = options.unstable_isKnownESModule;
  const dependencyMapReservedName =
    options.unstable_inlineDependencyMap === true
      ? options.dependencyMapReservedName
      : null;
  // Only a `require` of a literal module ID is cheaper than the helper.
  if (
    liveDefaultImportCallName != null &&
    isKnownESModule != null &&
    dependencyMapReservedName != null
  ) {
    const dependencies = Array.from(module.dependencies.values());
    code = inlineESModuleDefaultImports(
      code,
      liveDefaultImportCallName,
      dependencyMapReservedName,
      index => {
        const dependency = dependencies[index];
        return (
          isResolvedDependency(dependency) &&
          isKnownESModule(dependency.absolutePath)
        );
      },
    );
  }

  if (dependencyMapReservedName != null) {
    return wrapModuleWithInlinedDependencyIds(
      module,
      code,
      dependencyMapReservedName,
      options,
    );
  }

  const params = getModuleParams(module, options);
  return addParamsToDefineCall(code, ...params);
}

/**
 * Replaces the module ID placeholder, which the transformer emits in
 * `$SHBuiltin.moduleFactory(<placeholder>, factory)` under
 * `unstable_staticHermesOptimizedRequire`, with the module's ID, right-padded
 * to the placeholder's length so that the code after it keeps its columns and
 * the module's source map stays valid. For module ID 42:
 *
 *   __d($SHBuiltin.moduleFactory(_$$_METRO_MODULE_ID, function (...) {...}));
 *   __d($SHBuiltin.moduleFactory(42                 , function (...) {...}));
 *
 * Minified code puts the whole module on one line, so without the padding the
 * entire module's mappings would be wrong.
 */
export function inlineModuleIdPlaceholder(
  code: string,
  moduleId: number | string,
): string {
  const index = code.indexOf(MODULE_ID_PLACEHOLDER);
  if (index === -1) {
    return code;
  }
  const idStr = JSON.stringify(moduleId);
  if (idStr.length > MODULE_ID_PLACEHOLDER.length) {
    // Stop the build rather than silently emit an incorrect source map.
    throw new Error(
      `Module ID ${idStr} is longer than ${MODULE_ID_PLACEHOLDER}, so it can't be inlined.`,
    );
  }
  return (
    code.slice(0, index) +
    idStr.padEnd(MODULE_ID_PLACEHOLDER.length) +
    code.slice(index + MODULE_ID_PLACEHOLDER.length)
  );
}

// Whitespace that keeps what follows it on the same line.
const WS = '[\t ]*';

// The source of a pattern that matches a dependency map reference, as
// `inlineModuleIdReferences` defines one, and captures its index.
function getDependencyMapReferencePattern(
  dependencyMapReservedName: string,
): string {
  return (
    escapeRegex(dependencyMapReservedName) + `${WS}\\[${WS}([0-9]+)${WS}\\]`
  );
}

/**
 * Rewrites the default imports of known ES modules, which the transformer
 * emits under `unstable_liveBindings` as `importDefault(<dependency>)`, to
 * `require(<dependency>)`, which returns the same object for an ES module.
 * Each remaining token keeps its position, so that the module's source map
 * stays valid:
 *
 *   _$$_IMPORT_DEFAULT(_dependencyMap[0]).default
 *   require           (_dependencyMap[0]).default
 *
 * Calls are found by pattern, under the assumptions of
 * `inlineModuleIdReferences`: no code but the transformer's contains
 * `dependencyMapReservedName`. `liveDefaultImportCallName` is the name that
 * the transformer gave `importDefault`, which it only reports for a module
 * where `require` names the factory's parameter at each call.
 */
export function inlineESModuleDefaultImports(
  code: string,
  liveDefaultImportCallName: string,
  dependencyMapReservedName: string,
  isESModuleDependency: (dependencyIndex: number) => boolean,
): string {
  const paddedRequireName = 'require'.padEnd(liveDefaultImportCallName.length);
  return code.replace(
    new RegExp(
      escapeRegex(liveDefaultImportCallName) +
        `(${WS}\\(${WS}${getDependencyMapReferencePattern(dependencyMapReservedName)}${WS}\\))`,
      'g',
    ),
    (call, dependencyArgument, dependencyIndex) =>
      isESModuleDependency(Number.parseInt(dependencyIndex, 10))
        ? paddedRequireName + dependencyArgument
        : call,
  );
}

function getModuleVerboseName(module: Module<>, options: Options): string {
  // The relative path of the module, to make debugging easier. This is mapped
  // to `module.verboseName` in `require.js`.
  return getModuleDisplayPath(module.path, options.projectRoot);
}

// Default value stored in the `__d(...)` `paths` object for an async
// dependency: a server-relative `.bundle?` URL propagating most search params
// from the main bundle's URL. Overridable via
// `options.unstable_getAsyncDependencyPath`.
function getDefaultAsyncDependencyPath(
  dependency: ResolvedDependency,
  options: Options,
): string {
  invariant(
    options.sourceUrl != null,
    'sourceUrl is required when includeAsyncPaths is true',
  );

  // TODO: Only include path if the target is not in the bundle

  // Construct a server-relative URL for the split bundle, propagating
  // most parameters from the main bundle's URL.

  const {searchParams} = new URL(jscSafeUrl.toNormalUrl(options.sourceUrl));
  if (options.platform != null) {
    searchParams.set('platform', options.platform);
  }
  searchParams.set('modulesOnly', 'true');
  searchParams.set('runModule', 'false');
  if (isVirtualModulePath(dependency.absolutePath)) {
    searchParams.set(VIRTUAL_MODULE_URL_PARAM, 'true');
  }

  const bundlePath = path.relative(
    options.serverRoot,
    getModuleSourcePath(dependency.absolutePath),
  );
  return (
    '/' +
    // TODO: This is not the proper Metro URL encoding of a file path
    // Keep the file extension: the server strips only the `.bundle` suffix, so
    // the chunk resolves to this exact file and not to a sibling found through
    // `sourceExts` (e.g. `index.js` instead of `index.cjs`).
    normalizePathSeparatorsToPosix(bundlePath) +
    '.bundle?' +
    searchParams.toString()
  );
}

function getModuleDependencies(
  module: Module<>,
  options: Options,
): {
  moduleId: number | string,
  dependencyMapArray: Array<number | string | null>,
  paths: {[moduleID: number | string]: ReadonlyJsonData},
  hasPaths: boolean,
} {
  const moduleId = options.createModuleId(module.path);

  const paths: {[moduleID: number | string]: ReadonlyJsonData} = {};
  let hasPaths = false;
  const getAsyncDependencyPath =
    options.unstable_getAsyncDependencyPath ?? getDefaultAsyncDependencyPath;
  const dependencyMapArray = Array.from(module.dependencies.values()).map(
    dependency => {
      if (!isResolvedDependency(dependency)) {
        // An unresolved dependency, which should cause a runtime error
        // when required.
        return null;
      }
      const id = options.createModuleId(dependency.absolutePath);
      if (options.includeAsyncPaths && dependency.data.data.asyncType != null) {
        hasPaths = true;
        const asyncDependencyPath = getAsyncDependencyPath(dependency, options);
        if (asyncDependencyPath != null) {
          paths[id] = asyncDependencyPath;
        }
      }
      return id;
    },
  );

  return {moduleId, dependencyMapArray, paths, hasPaths};
}

// Adds the module's flags to the arguments of its define call, which end with
// the dependency map when there is one. Flags of 0 are written only in
// development with `unstable_liveBindings`.
function pushModuleFlags(
  params: Array<unknown>,
  module: Module<>,
  options: Options,
): void {
  // Only a transform with live bindings marks a module's output.
  const flags =
    getJsOutput(module).data.unstable_isMarkedByModuleSystem === true
      ? MODULE_FLAGS.IS_MARKED_ES_MODULE
      : 0;
  if (flags === 0 && !(options.dev && options.unstable_liveBindings === true)) {
    return;
  }
  if (params.length === 1) {
    // The flags come after the dependency map.
    params.push(null);
  }
  params.push(flags);
}

export function getModuleParams(
  module: Module<>,
  options: Options,
): Array<unknown> {
  const {moduleId, dependencyMapArray, paths, hasPaths} = getModuleDependencies(
    module,
    options,
  );

  const params: Array<unknown> = [moduleId];

  // As an optimisation: we only emit an argument for the dependency map if
  // it is non-empty. This is safe because either `dependencyMapReservedName`
  // is set and we have enforced there are no string occurrences of that name,
  // or we have used `generateUid` to generate an unbound name for it.
  if (hasPaths) {
    params.push({
      // $FlowFixMe[not-an-object] Intentionally spreading an array into an object
      ...dependencyMapArray,
      paths,
    });
  } else if (dependencyMapArray.length > 0) {
    params.push(dependencyMapArray);
  } else if (options.dev) {
    // In dev we have one more argument (below), so emit a null to preserve its
    // position.
    params.push(null);
  }

  pushModuleFlags(params, module, options);

  if (options.dev) {
    params.push(getModuleVerboseName(module, options));
  }

  return params;
}

// Wraps a module after inlining resolved module IDs into its body (via
// `inlineModuleIdReferences`). Because synchronous `<dependencyMap>[i]`
// references are replaced with literal IDs, the dependency-map array argument is
// redundant and dropped. Async requires still read `<dependencyMap>.paths`, so a
// `{paths}` object is passed in the dependency-map argument slot when needed. In
// dev, an empty array keeps that slot occupied so the verbose-name argument
// stays in position.
function wrapModuleWithInlinedDependencyIds(
  module: Module<>,
  code: string,
  dependencyMapReservedName: string,
  options: Options,
): string {
  const {moduleId, dependencyMapArray, paths, hasPaths} = getModuleDependencies(
    module,
    options,
  );

  const inlinedCode = inlineModuleIdReferences(
    code,
    dependencyMapReservedName,
    dependencyMapArray.map(id => (id == null ? 'null' : id)),
  );

  const params: Array<unknown> = [moduleId];
  if (hasPaths) {
    params.push({paths});
  } else if (options.dev) {
    params.push(null);
  }
  pushModuleFlags(params, module, options);
  if (options.dev) {
    params.push(getModuleVerboseName(module, options));
  }

  return addParamsToDefineCall(inlinedCode, ...params);
}

/**
 * Fast path for inlining module IDs as a cheap string operation, requiring
 * neither parsing nor any adjustment to the source map.
 *
 * Assumptions:
 * 1. `dependencyMapReservedName` is a globally reserved string; there are
 *    no false positives.
 * 2. The longest module ID in the bundle does not exceed a length of
 *    `dependencyMapReservedName.length + 3`. (We assert this below.)
 * 3. False negatives (failing to inline occasionally if an assumption
 *    isn't met) are rare to nonexistent, but safe if they do occur.
 *
 * Syntax definitions:
 * 1. A dependency map reference is a member expression which, if parsed,
 *    would have the form:
 *      MemberExpression
 *      ├──object: Identifier (name = dependencyMapReservedName)
 *      ├──property: NumericLiteral (value = some integer)
 *      └──computed: true
 * 2. The concrete form of a dependency map reference may contain embedded
 *    tabs or spaces, but no newlines (which would complicate source maps),
 *    parens (which would complicate detection) or comments (likewise).
 * 3. The numeric literal in a dependency map reference is a base-10
 *    integer printed as a simple sequence of digits.
 */
export function inlineModuleIdReferences(
  code: string,
  dependencyMapReservedName: string,
  dependencyIds: ReadonlyArray<number | string>,
  {
    ignoreMissingDependencyMapReference = false,
  }: Readonly<{ignoreMissingDependencyMapReference?: boolean}> = {},
): string {
  if (!dependencyIds.length) {
    // Nothing to inline in this module.
    return code;
  }

  if (!code.includes(dependencyMapReservedName)) {
    if (ignoreMissingDependencyMapReference) {
      return code;
    }

    // If we're here, the module was probably generated by some code that
    // doesn't make the dependency map name externally configurable, or a
    // mock that needs to be updated.
    throw new Error(
      `Module has dependencies but does not use the preconfigured dependency map name '${dependencyMapReservedName}'\n` +
        'This is an internal error in Metro.',
    );
  }
  const depMapReferenceRegex = new RegExp(
    getDependencyMapReferencePattern(dependencyMapReservedName),
    'g',
  );
  const inlinedCode = code.replace(depMapReferenceRegex, (match, depIndex) => {
    const idStr = dependencyIds[Number.parseInt(depIndex, 10)].toString();
    if (idStr.length > match.length) {
      // Stop the build rather than silently emit an incorrect source map.
      throw new Error(
        `Module ID doesn't fit in available space; add ${
          idStr.length - match.length
        } more characters to 'dependencyMapReservedName'.`,
      );
    }
    return idStr.padEnd(match.length);
  });
  return inlinedCode;
}

function escapeRegex(str: string): string {
  // From http://stackoverflow.com/questions/14076210/
  return str.replace(/([.?*+^$[\]\\(){}|-])/g, '\\$1');
}

export function getJsOutput(
  module: Readonly<{
    output: ReadonlyArray<MixedOutput>,
    path?: string,
    ...
  }>,
): JsOutput {
  const jsModules = module.output.filter(({type}) => type.startsWith('js/'));

  invariant(
    jsModules.length === 1,
    `Modules must have exactly one JS output, but ${
      module.path ?? 'unknown module'
    } has ${jsModules.length} JS outputs.`,
  );

  const jsOutput: JsOutput = jsModules[0] as any;

  invariant(
    Number.isFinite(jsOutput.data.lineCount),
    `JS output must populate lineCount, but ${
      module.path ?? 'unknown module'
    } has ${jsOutput.type} output with lineCount '${jsOutput.data.lineCount}'`,
  );

  return jsOutput;
}

export function isJsModule(module: Module<>): boolean {
  return module.output.filter(isJsOutput).length > 0;
}

function isJsOutput(output: MixedOutput): boolean {
  return output.type.startsWith('js/');
}
