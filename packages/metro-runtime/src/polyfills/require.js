/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 * @polyfill
 */

'use strict';

/* eslint-disable no-bitwise */

declare var __DEV__: boolean;
declare var __METRO_GLOBAL_PREFIX__: string;
// Whether modules have live bindings. Metro's transformer replaces each use
// with a boolean and keeps only the code for it. Built any other way, the name
// is undeclared, so each use checks `typeof` first and reads it as false.
declare var __METRO_LIVE_BINDINGS__: boolean;

// A simpler $ArrayLike<T>. Not iterable and doesn't have a `length`.
// This is compatible with actual arrays as well as with objects that look like
// {0: 'value', 1: '...'}
type ArrayIndexable<T> = Readonly<{
  [indexer: number]: T,
  ...
}>;
type DependencyMap = Readonly<
  ArrayIndexable<ModuleID> & {
    paths?: {[id: ModuleID]: string},
  },
>;
type InverseDependencyMap = {[key: ModuleID]: Array<ModuleID>, ...};
type Exports = any;
type FactoryFn = (
  global: any,
  require: RequireFn,
  metroImportDefault: RequireFn,
  metroImportAll: RequireFn,
  moduleObject: {exports: {...}, ...},
  exports: {...},
  dependencyMap: ?DependencyMap,
  // Only with live bindings.
  linkExports?: LinkExportsFn,
) => void;
type ExportsObject = {[key: string]: unknown};
type LinkExportsFn = (
  moduleId: ModuleID,
  exportTo: ExportsObject | ReadonlyArray<string>,
  names?: ReadonlyArray<string> | ExportsObject | string,
  importedNames?: ReadonlyArray<string> | string,
) => void;
type HotModuleReloadingCallback = () => void;
type HotModuleReloadingData = {
  _acceptCallback: ?HotModuleReloadingCallback,
  _disposeCallback: ?HotModuleReloadingCallback,
  _didAccept: boolean,
  accept: (callback?: HotModuleReloadingCallback) => void,
  dispose: (callback?: HotModuleReloadingCallback) => void,
};
type ModuleID = number;
type Module = {
  id?: ModuleID,
  exports: Exports,
  hot?: HotModuleReloadingData,
  ...
};
type ModuleDefinition = {
  dependencyMap: ?DependencyMap,
  error?: any,
  factory: FactoryFn,
  // Without live bindings.
  hasError: boolean,
  // With live bindings, in place of `hasError`: bit 0 (1) while the module is
  // in error, and the flags that it was defined with (`MODULE_FLAGS` in the
  // serializer):
  //   2: the module system marks the exports as an ES module's.
  //   4: the exports are values that the module assigns itself, which another
  //      module can copy once it has loaded (see `exportFrom`).
  //   8: the module may assign an export again once it has loaded, so its
  //      exports are never final.
  flags: number,
  hot?: HotModuleReloadingData,
  importedAll: any,
  importedDefault: any,
  isInitialized: boolean,
  path?: string,
  publicModule: Module,
  verboseName?: string,
};
type ModuleList = Map<number, ModuleDefinition>;
export type RequireFn = (id: ModuleID | VerboseModuleNameForDev) => Exports;
export type DefineFn = (
  factory: FactoryFn,
  moduleId: number,
  dependencyMap?: DependencyMap,
  verboseName?: string,
  inverseDependencies?: InverseDependencyMap,
) => void;

type VerboseModuleNameForDev = string;
type ModuleDefiner = (moduleId: ModuleID) => void;

// The bundle's prelude declares `__METRO_GLOBAL_PREFIX__` as a global
// immediately before this runs, and any later bundle in the same realm (e.g.
// a Module Federation remote) reassigns it. Read it once, so that this module
// system keeps addressing its own globals.
const GLOBAL_PREFIX: string = __METRO_GLOBAL_PREFIX__;

global[`${GLOBAL_PREFIX}__r`] = metroRequire as RequireFn;
global[`${GLOBAL_PREFIX}__d`] = define as DefineFn;
global[`${GLOBAL_PREFIX}__c`] = clear;
global[`${GLOBAL_PREFIX}__registerSegment`] = registerSegment;

var modules = clear();

// Don't use a Symbol here, it would pull in an extra polyfill with all sorts of
// additional stuff (e.g. Array.from).
const EMPTY = {};
const CYCLE_DETECTED = {};
const {hasOwnProperty} = {};

if (__DEV__) {
  global.$RefreshReg$ = global.$RefreshReg$ ?? (() => {});
  global.$RefreshSig$ = global.$RefreshSig$ ?? (() => type => type);
}

function clear(): ModuleList {
  modules = new Map();

  // We return modules here so that we can assign an initial value to modules
  // when defining it. Otherwise, we would have to do "let modules = null",
  // which will force us to add "nullthrows" everywhere.
  return modules;
}

if (__DEV__) {
  var verboseNamesToModuleIds: Map<string, number> = new Map();
  var getModuleIdForVerboseName = (verboseName: string): number => {
    const moduleId = verboseNamesToModuleIds.get(verboseName);
    if (moduleId == null) {
      throw new Error(`Unknown named module: "${verboseName}"`);
    }
    return moduleId;
  };
  var initializingModuleIds: Array<number> = [];
}

function define(
  factory: FactoryFn,
  moduleId: number,
  dependencyMap?: DependencyMap,
): void {
  if (
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
    __METRO_LIVE_BINDINGS__
  ) {
    // With live bindings, the fourth argument is the module's flags, which a
    // development bundle always has, before the arguments that only
    // development has.
    if (__DEV__) {
      if (typeof arguments[3] !== 'number') {
        throw new Error(
          // A serializer that writes no flags has the name in their place.
          `Module ${typeof arguments[3] === 'string' ? arguments[3] : moduleId} was defined without flags. ` +
            'With `unstable_liveBindings`, the fourth argument of `__d` must ' +
            'be a number, which comes before the name of the module. A custom ' +
            'serializer has to write it, as `wrapModule` in Metro does.',
        );
      }
    }
  }
  if (modules.has(moduleId)) {
    if (__DEV__) {
      // (We take `inverseDependencies` from `arguments` to avoid an unused
      // named parameter in `define` in production.
      const inverseDependencies =
        typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
        __METRO_LIVE_BINDINGS__
          ? arguments[5]
          : arguments[4];

      // If the module has already been defined and the define method has been
      // called with inverseDependencies, we can hot reload it.
      if (inverseDependencies) {
        if (
          typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
          __METRO_LIVE_BINDINGS__
        ) {
          // The module takes the flags that it is defined with now. Whether it
          // is in error decides if the update runs it, as without live
          // bindings.
          const existing = modules.get(moduleId);
          if (existing != null) {
            existing.flags = (existing.flags & 1) | arguments[3];
          }
        }
        global[`${GLOBAL_PREFIX}__accept`](
          moduleId,
          factory,
          dependencyMap,
          inverseDependencies,
        );
      }
    }

    // prevent repeated calls to `global.nativeRequire` to overwrite modules
    // that are already loaded
    return;
  }

  const mod: ModuleDefinition =
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
      ? // $FlowFixMe[incompatible-type] A record has `flags` in place of `hasError` with live bindings.
        {
          dependencyMap,
          factory,
          // Production output omits flags of 0. Hermes allocates to read an
          // argument that wasn't passed, and not to read how many were.
          flags: arguments.length > 3 ? arguments[3] : 0,
          importedAll: EMPTY,
          importedDefault: EMPTY,
          isInitialized: false,
          publicModule: {exports: {}},
        }
      : // $FlowFixMe[incompatible-type] A record has no `flags` without live bindings.
        {
          dependencyMap,
          factory,
          hasError: false,
          importedAll: EMPTY,
          importedDefault: EMPTY,
          isInitialized: false,
          publicModule: {exports: {}},
        };

  modules.set(moduleId, mod);

  if (__DEV__) {
    // HMR
    mod.hot = createHotReloadingObject();

    // DEBUGGABLE MODULES NAMES
    // we take `verboseName` from `arguments` to avoid an unused named parameter
    // in `define` in production.
    const verboseName: string | void =
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
        ? arguments[4]
        : arguments[3];
    if (verboseName) {
      mod.verboseName = verboseName;
      verboseNamesToModuleIds.set(verboseName, moduleId);
    }
  }
}

function metroRequire(
  moduleId: ModuleID | VerboseModuleNameForDev | null,
  maybeNameForDev?: string,
): Exports {
  // Unresolved optional dependencies are nulls in dependency maps
  // eslint-disable-next-line lint/strictly-null
  if (moduleId === null) {
    if (__DEV__ && typeof maybeNameForDev === 'string') {
      throw new Error("Cannot find module '" + maybeNameForDev + "'");
    }
    throw new Error('Cannot find module');
  }

  if (__DEV__ && typeof moduleId === 'string') {
    const verboseName = moduleId;
    moduleId = getModuleIdForVerboseName(verboseName);
    console.warn(
      `Requiring module "${verboseName}" by name is only supported for ` +
        'debugging purposes and will BREAK IN PRODUCTION!',
    );
  }

  //$FlowFixMe[incompatible-type]: at this point we know that moduleId is a number
  const moduleIdReallyIsNumber: number = moduleId;

  if (__DEV__) {
    const initializingIndex = initializingModuleIds.indexOf(
      moduleIdReallyIsNumber,
    );
    if (initializingIndex !== -1) {
      const cycle = initializingModuleIds
        .slice(initializingIndex)
        .map((id: number) => modules.get(id)?.verboseName ?? '[unknown]');
      if (shouldPrintRequireCycle(cycle)) {
        cycle.push(cycle[0]); // We want to print A -> B -> A:
        console.warn(
          `Require cycle: ${cycle.join(' -> ')}\n\n` +
            'Require cycles are allowed, but can result in uninitialized values. ' +
            'Consider refactoring to remove the need for a cycle.',
        );
      }
    }
  }

  const module = modules.get(moduleIdReallyIsNumber);

  return module && module.isInitialized
    ? module.publicModule.exports
    : guardedLoadModule(moduleIdReallyIsNumber, module);
}

// We print require cycles unless they match a pattern in the
// `requireCycleIgnorePatterns` configuration.
function shouldPrintRequireCycle(modules: ReadonlyArray<?string>): boolean {
  const regExps = global[GLOBAL_PREFIX + '__requireCycleIgnorePatterns'];
  if (!Array.isArray(regExps)) {
    return true;
  }

  const isIgnored = (module: ?string) =>
    module != null && regExps.some(regExp => regExp.test(module));

  // Print the cycle unless any part of it is ignored
  return modules.every(module => !isIgnored(module));
}

// True while the module's factory is running, when its exports may be incomplete
// and must not be cached. In production, `factory` is cleared once it has run.
function isLoading(id: number, module: ModuleDefinition): boolean {
  if (__DEV__) {
    return initializingModuleIds.includes(id);
  }
  // Loose equality (`!= null`) is slower in Hermes.
  // eslint-disable-next-line lint/strictly-null
  return module.factory !== undefined && module.isInitialized;
}

function metroImportDefault(
  moduleId: ModuleID | VerboseModuleNameForDev,
): any | Exports {
  if (__DEV__ && typeof moduleId === 'string') {
    const verboseName = moduleId;
    moduleId = getModuleIdForVerboseName(verboseName);
  }

  //$FlowFixMe[incompatible-type]: at this point we know that moduleId is a number
  const moduleIdReallyIsNumber: number = moduleId;

  const maybeInitializedModule = modules.get(moduleIdReallyIsNumber);

  if (
    maybeInitializedModule &&
    maybeInitializedModule.importedDefault !== EMPTY
  ) {
    return maybeInitializedModule.importedDefault;
  }

  const exports: Exports = metroRequire(moduleIdReallyIsNumber);
  // With live bindings, an object to read the default export from at each
  // use: the exports of an ES module, which may still be loading, or
  // `{default: exports}` for any other module.
  const importedDefault: any | Exports =
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
      ? exports && exports.__esModule
        ? exports
        : {default: exports}
      : exports && exports.__esModule
        ? exports.default
        : exports;

  // $FlowFixMe[incompatible-type] The `metroRequire` call above would have thrown if modules[id] was null
  const initializedModule: ModuleDefinition = modules.get(
    moduleIdReallyIsNumber,
  );
  if (!isLoading(moduleIdReallyIsNumber, initializedModule)) {
    initializedModule.importedDefault = importedDefault;
  }
  return importedDefault;
}
metroRequire.importDefault =
  typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
    ? (moduleId: ModuleID | VerboseModuleNameForDev): any | Exports =>
        metroImportDefault(moduleId).default
    : metroImportDefault;

function metroImportAll(
  moduleId: ModuleID | VerboseModuleNameForDev | number,
): any | Exports | {[key: string]: any} {
  if (__DEV__ && typeof moduleId === 'string') {
    const verboseName = moduleId;
    moduleId = getModuleIdForVerboseName(verboseName);
  }

  //$FlowFixMe[incompatible-type]: at this point we know that moduleId is a number
  const moduleIdReallyIsNumber: number = moduleId;

  const maybeInitializedModule = modules.get(moduleIdReallyIsNumber);

  if (maybeInitializedModule) {
    if (maybeInitializedModule.importedAll !== EMPTY) {
      return maybeInitializedModule.importedAll;
    }
  } else if (
    moduleId != null &&
    !global.nativeRequire &&
    !moduleDefinersBySegmentID[
      definingSegmentByModuleID.get(moduleIdReallyIsNumber) ?? 0
    ]
  ) {
    // Nothing can define this module, so throw to the caller, which may be able
    // to load it and retry, rather than report a fatal error.
    throw unknownModuleError(moduleIdReallyIsNumber);
  }

  const exports: Exports = metroRequire(moduleIdReallyIsNumber);
  let importedAll: Exports | {[key: string]: any};

  if (exports && exports.__esModule) {
    importedAll = exports;
  } else {
    importedAll = {} as {[key: string]: any};

    // Refrain from using Object.assign, it has to work in ES3 environments.
    if (exports) {
      for (const key: string in exports) {
        if (hasOwnProperty.call(exports, key)) {
          importedAll[key] = exports[key];
        }
      }
    }

    importedAll.default = exports;
  }

  // $FlowFixMe[incompatible-type] The `metroRequire` call above would have thrown if modules[id] was null
  const initializedModule: ModuleDefinition = modules.get(
    moduleIdReallyIsNumber,
  );
  if (!isLoading(moduleIdReallyIsNumber, initializedModule)) {
    initializedModule.importedAll = importedAll;
  }
  return importedAll;
}
metroRequire.importAll = metroImportAll;

// The `require.context()` syntax is never executed in the runtime because it is converted
// to `require()` in `metro/src/ModuleGraph/worker/collectDependencies.js` after collecting
// dependencies. If the feature flag is not enabled then the conversion never takes place and this error is thrown (development only).
metroRequire.context = function fallbackRequireContext() {
  if (__DEV__) {
    throw new Error(
      'The experimental Metro feature `require.context` is not enabled in your project.\nThis can be enabled by setting the `transformer.unstable_allowRequireContext` property to `true` in your Metro configuration.',
    );
  }
  throw new Error(
    'The experimental Metro feature `require.context` is not enabled in your project.',
  );
};

// `require.resolveWeak()` is a compile-time primitive (see collectDependencies.js)
metroRequire.resolveWeak = function fallbackRequireResolveWeak() {
  if (__DEV__) {
    throw new Error(
      'require.resolveWeak cannot be called dynamically. Ensure you are using the same version of `metro` and `metro-runtime`.',
    );
  }
  throw new Error('require.resolveWeak cannot be called dynamically.');
};

let inGuard = false;
function guardedLoadModule(
  moduleId: ModuleID,
  module: ?ModuleDefinition,
): Exports {
  if (!inGuard && global.ErrorUtils) {
    inGuard = true;
    let returnValue;
    try {
      returnValue = loadModuleImplementation(moduleId, module);
    } catch (e) {
      // TODO: (moti) T48204692 Type this use of ErrorUtils.
      global.ErrorUtils.reportFatalError(e);
    }
    inGuard = false;
    return returnValue;
  } else {
    return loadModuleImplementation(moduleId, module);
  }
}

const ID_MASK_SHIFT = 16;
const LOCAL_ID_MASK = ~0 >>> ID_MASK_SHIFT;

function unpackModuleId(moduleId: ModuleID): {
  localId: number,
  segmentId: number,
  ...
} {
  const segmentId = moduleId >>> ID_MASK_SHIFT;
  const localId = moduleId & LOCAL_ID_MASK;
  return {segmentId, localId};
}
metroRequire.unpackModuleId = unpackModuleId;

function packModuleId(value: {
  localId: number,
  segmentId: number,
  ...
}): ModuleID {
  return (value.segmentId << ID_MASK_SHIFT) + value.localId;
}
metroRequire.packModuleId = packModuleId;

const moduleDefinersBySegmentID: Array<?ModuleDefiner> = [];
const definingSegmentByModuleID: Map<ModuleID, number> = new Map();

function registerSegment(
  segmentId: number,
  moduleDefiner: ModuleDefiner,
  moduleIds: ?ReadonlyArray<ModuleID>,
): void {
  moduleDefinersBySegmentID[segmentId] = moduleDefiner;
  if (__DEV__) {
    if (segmentId === 0 && moduleIds) {
      throw new Error(
        'registerSegment: Expected moduleIds to be null for main segment',
      );
    }
    if (segmentId !== 0 && !moduleIds) {
      throw new Error(
        'registerSegment: Expected moduleIds to be passed for segment #' +
          segmentId,
      );
    }
  }
  if (moduleIds) {
    moduleIds.forEach(moduleId => {
      if (!modules.has(moduleId) && !definingSegmentByModuleID.has(moduleId)) {
        definingSegmentByModuleID.set(moduleId, segmentId);
      }
    });
  }
}

function loadModuleImplementation(
  moduleId: ModuleID,
  module: ?ModuleDefinition,
): Exports {
  if (!module && moduleDefinersBySegmentID.length > 0) {
    const segmentId = definingSegmentByModuleID.get(moduleId) ?? 0;
    const definer = moduleDefinersBySegmentID[segmentId];
    if (definer != null) {
      definer(moduleId);
      module = modules.get(moduleId);
      definingSegmentByModuleID.delete(moduleId);
    }
  }

  const nativeRequire = global.nativeRequire;
  if (!module && nativeRequire) {
    const {segmentId, localId} = unpackModuleId(moduleId);
    nativeRequire(localId, segmentId);
    module = modules.get(moduleId);
  }

  if (!module) {
    throw unknownModuleError(moduleId);
  }

  if (
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
    __METRO_LIVE_BINDINGS__
  ) {
    // A module that has no flags and isn't in error, as most CommonJS modules,
    // needs neither check.
    const flags = module.flags;
    if (flags !== 0) {
      if (flags & 1) {
        throw module.error;
      }
      // The module system marks the exports of a module with this flag before
      // the module runs, so the module doesn't define `__esModule` itself.
      if (flags & 2) {
        Object.defineProperty(
          module.publicModule.exports,
          '__esModule',
          ES_MODULE_MARKER,
        );
      }
    }
  } else if (module.hasError) {
    throw module.error;
  }

  if (__DEV__) {
    var Systrace = requireSystrace();
    var Refresh = requireRefresh();
  }

  // We must optimistically mark module as initialized before running the
  // factory to keep any require cycles inside the factory from causing an
  // infinite require loop.
  module.isInitialized = true;

  const {factory, dependencyMap} = module;
  if (__DEV__) {
    initializingModuleIds.push(moduleId);
  }
  try {
    if (__DEV__) {
      // $FlowFixMe[incompatible-use]: we know that __DEV__ is const and `Systrace` exists
      Systrace.beginEvent('JS_require_' + (module.verboseName || moduleId));
    }

    const moduleObject: Module = module.publicModule;

    if (__DEV__) {
      moduleObject.hot = module.hot;

      var prevRefreshReg = global.$RefreshReg$;
      var prevRefreshSig = global.$RefreshSig$;
      if (Refresh != null) {
        const RefreshRuntime = Refresh;
        global.$RefreshReg$ = (type, id) => {
          // prefix the id with global prefix to enable multiple HMR clients
          const prefixedModuleId = GLOBAL_PREFIX + ' ' + moduleId + ' ' + id;
          RefreshRuntime.register(type, prefixedModuleId);
        };
        global.$RefreshSig$ =
          RefreshRuntime.createSignatureFunctionForTransform;
      }
    }
    moduleObject.id = moduleId;

    // keep args in sync with defineModuleCode in
    // metro/src/Resolver/index.js
    // and metro/src/ModuleGraph/worker.js
    // `dependencyMap` is omitted when inlined, but `import()` still reads `paths`
    // from it.
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
      ? factory(
          global,
          metroRequire,
          metroImportDefault,
          metroImportAll,
          moduleObject,
          moduleObject.exports,
          dependencyMap ?? EMPTY,
          metroLinkExports,
        )
      : factory(
          global,
          metroRequire,
          metroImportDefault,
          metroImportAll,
          moduleObject,
          moduleObject.exports,
          dependencyMap ?? EMPTY,
        );

    // avoid removing factory in DEV mode as it breaks HMR
    if (!__DEV__) {
      // $FlowFixMe[incompatible-type]: This is only sound because we never call `factory` again
      module.factory = undefined;
      module.dependencyMap = undefined;
    }

    if (
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
      __METRO_LIVE_BINDINGS__
    ) {
      // Strict equality is faster in Hermes.
      // eslint-disable-next-line lint/strictly-null
      if (pendingExportAll !== null) {
        completeExportAll(pendingExportAll, moduleId, module);
      }
    }

    if (__DEV__) {
      // $FlowFixMe[incompatible-use]: we know that __DEV__ is const and `Systrace` exists
      Systrace.endEvent();

      if (Refresh != null) {
        // prefix the id with global prefix to enable multiple HMR clients
        const prefixedModuleId = GLOBAL_PREFIX + ' ' + moduleId;
        registerExportsForReactRefresh(
          Refresh,
          moduleObject.exports,
          prefixedModuleId,
        );
      }
    }

    return moduleObject.exports;
  } catch (e) {
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
      ? (module.flags |= 1)
      : (module.hasError = true);
    module.error = e;
    module.isInitialized = false;
    module.publicModule.exports = undefined;
    if (
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
      __METRO_LIVE_BINDINGS__
    ) {
      forgetExportAll(moduleId);
    }
    throw e;
  } finally {
    if (__DEV__) {
      if (initializingModuleIds.pop() !== moduleId) {
        throw new Error(
          'initializingModuleIds is corrupt; something is terribly wrong',
        );
      }
      global.$RefreshReg$ = prevRefreshReg;
      global.$RefreshSig$ = prevRefreshSig;
    }
  }
}

function unknownModuleError(id: ModuleID): Error {
  let message = 'Requiring unknown module "' + id + '".';
  if (__DEV__) {
    message +=
      ' If you are sure the module exists, try restarting Metro. ' +
      'You may also want to run `yarn` or `npm install`.';
  }
  return Error(message);
}

if (__DEV__) {
  // $FlowFixMe[prop-missing]
  metroRequire.Systrace = {
    beginEvent: (): void => {},
    endEvent: (): void => {},
  };
  // $FlowFixMe[prop-missing]
  metroRequire.getModules = (): ModuleList => {
    return modules;
  };

  // HOT MODULE RELOADING
  var createHotReloadingObject = function () {
    const hot: HotModuleReloadingData = {
      _acceptCallback: null,
      _disposeCallback: null,
      _didAccept: false,
      accept: (callback?: HotModuleReloadingCallback): void => {
        hot._didAccept = true;
        hot._acceptCallback = callback;
      },
      dispose: (callback?: HotModuleReloadingCallback): void => {
        hot._disposeCallback = callback;
      },
    };
    return hot;
  };

  let reactRefreshTimeout: null | ReturnType<typeof setTimeout> = null;

  // When a module is defined lazily via a segment definer, modules that
  // have not been required yet are absent from `modules`, and can't be walked
  // by Fast Refresh. This materialises an absent module definition on demand
  // by invoking its segment definer, which only *defines* the module
  // (registers its factory) without executing it. No-op if already defined.
  const ensureModuleRegistered = function (moduleId: ModuleID): void {
    if (modules.has(moduleId) || moduleDefinersBySegmentID.length === 0) {
      return;
    }
    const segmentId = definingSegmentByModuleID.get(moduleId) ?? 0;
    const definer = moduleDefinersBySegmentID[segmentId];
    if (definer != null) {
      definer(moduleId);
      definingSegmentByModuleID.delete(moduleId);
    }
  };

  const metroHotUpdateModule = function (
    id: ModuleID,
    factory: FactoryFn,
    dependencyMap: DependencyMap,
    inverseDependencies: InverseDependencyMap,
  ) {
    const mod = modules.get(id);
    if (!mod) {
      /* $FlowFixMe[constant-condition] Error discovered during Constant
       * Condition roll out. See https://fburl.com/workplace/1v97vimq. */
      if (factory) {
        // New modules are going to be handled by the define() method.
        return;
      }
      throw unknownModuleError(id);
    }

    // Some modules have known issues with hot reloading where their side effects
    // (such as style registration) don't properly re-execute in the correct
    // dependency order. The `unstable_forceFullRefreshPatterns` configuration allows
    // specifying patterns for modules that should trigger a full refresh
    // instead of attempting hot reload.
    const forceFullRefreshPatterns =
      global[GLOBAL_PREFIX + '__unstable_forceFullRefreshPatterns'];

    if (
      forceFullRefreshPatterns != null &&
      Array.isArray(forceFullRefreshPatterns) &&
      mod.verboseName != null &&
      forceFullRefreshPatterns.some(pattern =>
        pattern.test(mod.verboseName ?? ''),
      )
    ) {
      performFullRefresh('Module matched unstable_forceFullRefreshPatterns', {
        source: mod,
      });
      return;
    }

    if (
      !(typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
      __METRO_LIVE_BINDINGS__
        ? mod.flags & 1
        : mod.hasError) &&
      !mod.isInitialized
    ) {
      // The module hasn't actually been executed yet,
      // so we can always safely replace it.
      mod.factory = factory;
      mod.dependencyMap = dependencyMap;
      return;
    }

    const Refresh = requireRefresh();
    const refreshBoundaryIDs = new Set<ModuleID>();

    // In this loop, we will traverse the dependency tree upwards from the
    // changed module. Updates "bubble" up to the closest accepted parent.
    //
    // If we reach the module root and nothing along the way accepted the update,
    // we know hot reload is going to fail. In that case we return false.
    //
    // The main purpose of this loop is to figure out whether it's safe to apply
    // a hot update. It is only safe when the update was accepted somewhere
    // along the way upwards for each of its parent dependency module chains.
    //
    // We perform a topological sort because we may discover the same
    // module more than once in the list of things to re-execute, and
    // we want to execute modules before modules that depend on them.
    //
    // If we didn't have this check, we'd risk re-evaluating modules that
    // have side effects and lead to confusing and meaningless crashes.

    let didBailOut = false;
    let updatedModuleIDs;
    try {
      updatedModuleIDs = topologicalSort(
        [id], // Start with the changed module and go upwards
        pendingID => {
          // Modules delivered by a lazy segment definer are not present in
          // `modules` until first required - ensure they are defined.
          ensureModuleRegistered(pendingID);
          const pendingModule = modules.get(pendingID);
          if (pendingModule == null) {
            // Nothing to do.
            return [];
          }
          const pendingHot = pendingModule.hot;
          if (pendingHot == null) {
            throw new Error(
              '[Refresh] Expected module.hot to always exist in DEV.',
            );
          }
          // A module can be accepted manually from within itself.
          let canAccept = pendingHot._didAccept;
          if (!canAccept && Refresh != null) {
            // Or React Refresh may mark it accepted based on exports.
            const isBoundary = isReactRefreshBoundary(
              Refresh,
              pendingModule.publicModule.exports,
            );
            if (isBoundary) {
              canAccept = true;
              refreshBoundaryIDs.add(pendingID);
            }
          }
          if (canAccept) {
            // Don't look at parents.
            return [];
          }
          // If we bubble through the roof, there is no way to do a hot update.
          // Bail out altogether. This is the failure case.
          const parentIDs = inverseDependencies[pendingID];
          if (parentIDs.length === 0) {
            // Reload the app because the hot reload can't succeed.
            // This should work both on web and React Native.
            performFullRefresh('No root boundary', {
              source: mod,
              failed: pendingModule,
            });
            didBailOut = true;
            return [];
          }
          // This module can't handle the update but maybe all its parents can?
          // Put them all in the queue to run the same set of checks.
          return parentIDs;
        },
        () => didBailOut, // Should we stop?
      ).reverse();
    } catch (e) {
      if (e === CYCLE_DETECTED) {
        performFullRefresh('Dependency cycle', {
          source: mod,
        });
        return;
      }
      throw e;
    }

    if (didBailOut) {
      return;
    }

    // If we reached here, it is likely that hot reload will be successful.
    // Run the actual factories.
    const seenModuleIDs = new Set<ModuleID>();
    for (let i = 0; i < updatedModuleIDs.length; i++) {
      const updatedID = updatedModuleIDs[i];
      if (seenModuleIDs.has(updatedID)) {
        continue;
      }
      seenModuleIDs.add(updatedID);

      const updatedMod = modules.get(updatedID);
      if (updatedMod == null) {
        throw new Error('[Refresh] Expected to find the updated module.');
      }
      const prevExports = updatedMod.publicModule.exports;
      const didError = runUpdatedModule(
        updatedID,
        updatedID === id ? factory : undefined,
        updatedID === id ? dependencyMap : undefined,
      );
      const nextExports = updatedMod.publicModule.exports;

      if (didError) {
        // The user was shown a redbox about module initialization.
        // There's nothing for us to do here until it's fixed.
        return;
      }

      if (refreshBoundaryIDs.has(updatedID)) {
        // Since we just executed the code for it, it's possible
        // that the new exports make it ineligible for being a boundary.
        const isNoLongerABoundary = !isReactRefreshBoundary(
          Refresh,
          nextExports,
        );
        // It can also become ineligible if its exports are incompatible
        // with the previous exports.
        // For example, if you add/remove/change exports, we'll want
        // to re-execute the importing modules, and force those components
        // to re-render. Similarly, if you convert a class component
        // to a function, we want to invalidate the boundary.
        const didInvalidate = shouldInvalidateReactRefreshBoundary(
          Refresh,
          prevExports,
          nextExports,
        );
        if (isNoLongerABoundary || didInvalidate) {
          // We'll be conservative. The only case in which we won't do a full
          // reload is if all parent modules are also refresh boundaries.
          // In that case we'll add them to the current queue.
          const parentIDs = inverseDependencies[updatedID];
          if (parentIDs.length === 0) {
            // Looks like we bubbled to the root. Can't recover from that.
            performFullRefresh(
              isNoLongerABoundary
                ? 'No longer a boundary'
                : 'Invalidated boundary',
              {
                source: mod,
                failed: updatedMod,
              },
            );
            return;
          }
          // Schedule all parent refresh boundaries to re-run in this loop.
          for (let j = 0; j < parentIDs.length; j++) {
            const parentID = parentIDs[j];
            ensureModuleRegistered(parentID);
            const parentMod = modules.get(parentID);
            if (parentMod == null) {
              throw new Error('[Refresh] Expected to find parent module.');
            }
            const canAcceptParent = isReactRefreshBoundary(
              Refresh,
              parentMod.publicModule.exports,
            );
            if (canAcceptParent) {
              // All parents will have to re-run too.
              refreshBoundaryIDs.add(parentID);
              updatedModuleIDs.push(parentID);
            } else {
              performFullRefresh('Invalidated boundary', {
                source: mod,
                failed: parentMod,
              });
              return;
            }
          }
        }
      }
    }

    if (Refresh != null) {
      // Debounce a little in case there are multiple updates queued up.
      // This is also useful because __accept may be called multiple times.
      if (reactRefreshTimeout == null) {
        reactRefreshTimeout = setTimeout(() => {
          reactRefreshTimeout = null;
          // Update React components.
          Refresh.performReactRefresh();
        }, 30);
      }
    }
  };

  const topologicalSort = function <T>(
    roots: Array<T>,
    getEdges: (node: T) => Array<T>,
    earlyStop: (node: T) => boolean,
  ): Array<T> {
    const result = [];
    const visited = new Set<unknown>();
    const stack = new Set<unknown>();
    function traverseDependentNodes(node: T): void {
      if (stack.has(node)) {
        throw CYCLE_DETECTED;
      }
      if (visited.has(node)) {
        return;
      }
      visited.add(node);
      stack.add(node);
      const dependentNodes = getEdges(node);
      if (earlyStop(node)) {
        stack.delete(node);
        return;
      }
      dependentNodes.forEach(dependent => {
        traverseDependentNodes(dependent);
      });
      stack.delete(node);
      result.push(node);
    }
    roots.forEach(root => {
      traverseDependentNodes(root);
    });
    return result;
  };

  const runUpdatedModule = function (
    id: ModuleID,
    factory?: FactoryFn,
    dependencyMap?: DependencyMap,
  ): boolean {
    const mod = modules.get(id);
    if (mod == null) {
      throw new Error('[Refresh] Expected to find the module.');
    }

    const {hot} = mod;
    if (!hot) {
      throw new Error('[Refresh] Expected module.hot to always exist in DEV.');
    }

    if (hot._disposeCallback) {
      try {
        hot._disposeCallback();
      } catch (error) {
        console.error(
          `Error while calling dispose handler for module ${id}: `,
          error,
        );
      }
    }

    if (factory) {
      mod.factory = factory;
    }
    if (dependencyMap) {
      mod.dependencyMap = dependencyMap;
    }
    typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
      ? (mod.flags &= ~1)
      : (mod.hasError = false);
    mod.error = undefined;
    mod.importedAll = EMPTY;
    mod.importedDefault = EMPTY;
    mod.isInitialized = false;
    const prevExports = mod.publicModule.exports;
    mod.publicModule.exports = {};
    hot._didAccept = false;
    hot._acceptCallback = null;
    hot._disposeCallback = null;
    metroRequire(id);

    if (
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
        ? mod.flags & 1
        : mod.hasError
    ) {
      // This error has already been reported via a redbox.
      // We know it's likely a typo or some mistake that was just introduced.
      // Our goal now is to keep the rest of the application working so that by
      // the time user fixes the error, the app isn't completely destroyed
      // underneath the redbox. So we'll revert the module object to the last
      // successful export and stop propagating this update.
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__
        ? (mod.flags &= ~1)
        : (mod.hasError = false);
      mod.isInitialized = true;
      mod.error = null;
      mod.publicModule.exports = prevExports;
      // We errored. Stop the update.
      return true;
    }

    if (hot._acceptCallback) {
      try {
        hot._acceptCallback();
      } catch (error) {
        console.error(
          `Error while calling accept handler for module ${id}: `,
          error,
        );
      }
    }
    // No error.
    return false;
  };

  const performFullRefresh = (
    reason: string,
    modules: Readonly<{
      source?: ModuleDefinition,
      failed?: ModuleDefinition,
    }>,
  ) => {
    /* global window */
    if (
      typeof window !== 'undefined' &&
      window.location != null &&
      typeof window.location.reload === 'function'
    ) {
      window.location.reload();
    } else {
      const Refresh = requireRefresh();
      if (Refresh != null) {
        const sourceName = modules.source?.verboseName ?? 'unknown';
        const failedName = modules.failed?.verboseName ?? 'unknown';
        Refresh.performFullRefresh(
          `Fast Refresh - ${reason} <${sourceName}> <${failedName}>`,
        );
      } else {
        console.warn('Could not reload the application after an edit.');
      }
    }
  };

  // Check whether accessing an export may be side-effectful
  const isExportSafeToAccess = (
    moduleExports: Exports,
    key: string,
  ): boolean => {
    if (
      typeof __METRO_LIVE_BINDINGS__ !== 'undefined' &&
      __METRO_LIVE_BINDINGS__
    ) {
      // An export that forwards to another module's is not safe: that export
      // may be lazy, or a binding that isn't initialized yet.
      if (moduleExports != null && moduleExports.__esModule) {
        const descriptor = Object.getOwnPropertyDescriptor(moduleExports, key);
        return (
          descriptor == null ||
          descriptor.get == null ||
          !forwardingGetters.has(descriptor.get)
        );
      }
    }
    return (
      // Transformed ESM syntax uses getters to support live bindings - we
      // consider those safe. ESM itself does not allow user-defined getters
      // on exports.
      moduleExports?.__esModule ||
      // CommonJS modules exporting getters may have side-effects.
      Object.getOwnPropertyDescriptor(moduleExports, key)?.get == null
    );
  };

  // Modules that only export components become React Refresh boundaries.
  var isReactRefreshBoundary = function (
    Refresh: any,
    moduleExports: Exports,
  ): boolean {
    if (Refresh.isLikelyComponentType(moduleExports)) {
      return true;
    }
    if (moduleExports == null || typeof moduleExports !== 'object') {
      // Exit if we can't iterate over exports.
      return false;
    }
    let hasExports = false;
    let areAllExportsComponents = true;
    for (const key in moduleExports) {
      hasExports = true;
      if (key === '__esModule') {
        continue;
      } else if (!isExportSafeToAccess(moduleExports, key)) {
        // Don't invoke getters as they may have side effects.
        return false;
      }
      const exportValue = moduleExports[key];
      if (!Refresh.isLikelyComponentType(exportValue)) {
        areAllExportsComponents = false;
      }
    }
    return hasExports && areAllExportsComponents;
  };

  var shouldInvalidateReactRefreshBoundary = (
    Refresh: any,
    prevExports: Exports,
    nextExports: Exports,
  ) => {
    const prevSignature = getRefreshBoundarySignature(Refresh, prevExports);
    const nextSignature = getRefreshBoundarySignature(Refresh, nextExports);
    if (prevSignature.length !== nextSignature.length) {
      return true;
    }
    for (let i = 0; i < nextSignature.length; i++) {
      if (prevSignature[i] !== nextSignature[i]) {
        return true;
      }
    }
    return false;
  };

  // When this signature changes, it's unsafe to stop at this refresh boundary.
  var getRefreshBoundarySignature = (
    Refresh: any,
    moduleExports: Exports,
  ): Array<unknown> => {
    const signature = [];
    signature.push(Refresh.getFamilyByType(moduleExports));
    if (moduleExports == null || typeof moduleExports !== 'object') {
      // Exit if we can't iterate over exports.
      // (This is important for legacy environments.)
      return signature;
    }
    for (const key in moduleExports) {
      if (key === '__esModule') {
        continue;
      } else if (!isExportSafeToAccess(moduleExports, key)) {
        continue;
      }
      const exportValue = moduleExports[key];
      signature.push(key);
      signature.push(Refresh.getFamilyByType(exportValue));
    }
    return signature;
  };

  var registerExportsForReactRefresh = (
    Refresh: any,
    moduleExports: Exports,
    moduleID: string,
  ) => {
    Refresh.register(moduleExports, moduleID + ' %exports%');
    if (moduleExports == null || typeof moduleExports !== 'object') {
      // Exit if we can't iterate over exports.
      // (This is important for legacy environments.)
      return;
    }
    for (const key in moduleExports) {
      if (!isExportSafeToAccess(moduleExports, key)) {
        // Don't invoke getters as they may have side effects.
        continue;
      }
      const exportValue = moduleExports[key];
      const typeID = moduleID + ' %exports% ' + key;
      Refresh.register(exportValue, typeID);
    }
  };

  global[`${GLOBAL_PREFIX}__accept`] = metroHotUpdateModule;
}

if (__DEV__) {
  // The metro require polyfill can not have module dependencies.
  // The Systrace and ReactRefresh dependencies are, therefore, made publicly
  // available. Ideally, the dependency would be inversed in a way that
  // Systrace / ReactRefresh could integrate into Metro rather than
  // having to make them publicly available.

  var requireSystrace = function requireSystrace() {
    return (
      // $FlowFixMe[prop-missing]
      global[GLOBAL_PREFIX + '__SYSTRACE'] || metroRequire.Systrace
    );
  };

  var requireRefresh = function requireRefresh() {
    // GLOBAL_PREFIX and global.__METRO_GLOBAL_PREFIX__ differ from each other
    // when multiple module systems are used - e.g, in the context of Module
    // Federation, the first one would refer to the local prefix defined at the
    // top of the bundle, while the other always refers to the one coming from
    // the Host
    return (
      global[GLOBAL_PREFIX + '__ReactRefresh'] ||
      global[global.__METRO_GLOBAL_PREFIX__ + '__ReactRefresh'] ||
      // $FlowFixMe[prop-missing]
      metroRequire.Refresh
    );
  };
}

// #region Live bindings

// This region is last so that a module system built without live bindings is
// the same as if the region weren't here. Babel numbers the names that it
// generates (e.g. `_key2`) in source order, counting those in code that is
// then removed.
if (typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__) {
  // `export *` declarations that ran while the module they export from, or one
  // that it exports from in turn, was still loading. Keyed by the ID of the
  // loading module, each list holds pairs: the exports to complete, and the
  // exports to complete them from (null for the loading module's own).
  var pendingExportAll: null | Map<number, Array<null | ExportsObject>> = null;

  // These find and define a getter without creating a descriptor for each
  // export, as `Object.getOwnPropertyDescriptor` and `Object.defineProperty`
  // do.
  // $FlowFixMe[prop-missing] Annex B
  const lookupGetter = Object.prototype.__lookupGetter__;
  // $FlowFixMe[prop-missing] Annex B
  const defineGetter = Object.prototype.__defineGetter__;

  // An export that forwards to another module's is a configurable getter, so
  // that a lazy export, i.e. one whose getter loads that module, can be
  // redefined once read.
  const forward = (
    exportTo: ExportsObject,
    exported: string,
    get: () => unknown,
  ): void => {
    defineGetter.call(exportTo, exported, get);
    if (__DEV__) {
      forwardingGetters.add(get);
    }
  };

  const defineLazyExportOf = (
    exportTo: ExportsObject,
    exported: string,
    load: () => void,
  ): void => {
    forward(exportTo, exported, () => {
      load();
      return exportTo[exported];
    });
  };

  const finalExportDescriptor: PropertyDescriptor = {
    value: undefined,
    writable: true,
  };
  // With `isRedefinition`, `exportTo` already defines `exported` as a lazy
  // export.
  const defineFinalExport = (
    exportTo: ExportsObject,
    exported: string,
    value: unknown,
    isRedefinition: boolean,
  ): void => {
    if (isRedefinition) {
      // Replaces an accessor, which can't be assigned to.
      finalExportDescriptor.value = value;
      Object.defineProperty(exportTo, exported, finalExportDescriptor);
    } else {
      exportTo[exported] = value;
    }
  };

  const exportOneFrom = (
    exportTo: ExportsObject,
    exported: string,
    source: Exports,
    imported: string,
    isFinal: boolean,
    isRedefinition: boolean,
  ): void => {
    const getter = lookupGetter.call(source, imported);
    // Loose equality (`== null`) is slower in Hermes.
    // eslint-disable-next-line lint/strictly-null
    if (getter === undefined) {
      if (isFinal) {
        defineFinalExport(exportTo, exported, source[imported], isRedefinition);
      } else {
        forward(exportTo, exported, () => source[imported]);
      }
    } else {
      // The getter may be a lazy export, which loads a module when read, so
      // this export is lazy too. Once read, it's copied if it can no longer
      // change, and otherwise forwarded.
      forward(exportTo, exported, () => {
        const value = source[imported];
        // eslint-disable-next-line lint/strictly-null
        if (isFinal && lookupGetter.call(source, imported) === undefined) {
          defineFinalExport(exportTo, exported, value, true);
        } else {
          forward(exportTo, exported, () => source[imported]);
        }
        return value;
      });
    }
  };

  // The exports object that getters were last linked to, and about how many,
  // counted until there are more than 64, which is when Hermes switches an
  // object to dictionary mode itself. A module links its re-exports one after
  // another as it starts, and another module's in between restart the count.
  let lastLinkedTo: null | ExportsObject = null;
  let linkedCount = 0;
  const MAX_FAST_LINKED = 64;
  const placeholderGetter = (): void => {};

  // Counts the getters just linked to `exportTo` for `names`. V8 redefines an
  // accessor as a data property, as a lazy export is once read, in time that
  // grows with the object's number of properties, unless the object is in
  // dictionary mode. Past the limit, this replaces one of the object's getters
  // with another and back, which switches it for good.
  const countLinked = (
    exportTo: ExportsObject,
    names: ReadonlyArray<string>,
  ): void => {
    if (exportTo !== lastLinkedTo) {
      lastLinkedTo = exportTo;
      linkedCount = 0;
    }
    if (linkedCount > MAX_FAST_LINKED) {
      return;
    }
    linkedCount += names.length;
    if (linkedCount <= MAX_FAST_LINKED) {
      return;
    }
    for (let i = 0; i < names.length; i++) {
      const get = lookupGetter.call(exportTo, names[i]);
      // eslint-disable-next-line lint/strictly-null
      if (get !== undefined) {
        defineGetter.call(exportTo, names[i], placeholderGetter);
        defineGetter.call(exportTo, names[i], get);
        return;
      }
    }
  };

  // With `isCopyable`, every export of `source` is a value to copy.
  const exportAllFrom = (
    exportTo: ExportsObject,
    source: Exports,
    isFinal: boolean,
    isCopyable: boolean,
  ): void => {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      // An ES module's exports already have their own `__esModule`.
      if (key !== 'default' && !hasOwnProperty.call(exportTo, key)) {
        if (isCopyable) {
          exportTo[key] = source[key];
        } else {
          exportOneFrom(exportTo, key, source, key, isFinal, false);
        }
      }
    }
    if (!isCopyable) {
      countLinked(exportTo, keys);
    }
  };

  // Whether one of the pending `export *` declarations in the list will add to
  // the given exports.
  const isExportAllPendingTo = (
    pending: ReadonlyArray<null | ExportsObject>,
    exports: Exports,
  ): boolean => {
    for (let i = 0; i < pending.length; i += 2) {
      if (pending[i] === exports) {
        return true;
      }
    }
    return false;
  };

  // Forgets the `export *` declarations that were waiting for a module that
  // threw while loading, from which nothing more will come.
  var forgetExportAll = (moduleId: number): void => {
    const pendingByModule = pendingExportAll;
    if (pendingByModule != null && pendingByModule.delete(moduleId)) {
      if (pendingByModule.size === 0) {
        pendingExportAll = null;
      }
    }
  };

  // Gives the `export *` declarations that were waiting for the module to load
  // the exports that it defined after they ran.
  var completeExportAll = (
    pendingByModule: Map<number, Array<null | ExportsObject>>,
    moduleId: number,
    module: ModuleDefinition,
  ): void => {
    const pending = pendingByModule.get(moduleId);
    if (pending == null) {
      return;
    }
    pendingByModule.delete(moduleId);
    const exports = module.publicModule.exports;
    const isFinal = (module.flags & 8) === 0;
    for (let i = 0; i < pending.length; i += 2) {
      // $FlowFixMe[incompatible-type] Even entries are never null
      const exportTo: ExportsObject = pending[i];
      const source = pending[i + 1] ?? exports;
      // A CommonJS module may have replaced its exports with nothing.
      if (source != null) {
        exportAllFrom(exportTo, source, isFinal, false);
      }
    }
    if (pendingByModule.size === 0) {
      pendingExportAll = null;
      return;
    }
    // If these exports are themselves waiting for another module, then so is
    // everything that was waiting for them.
    pendingByModule.forEach(otherPending => {
      if (isExportAllPendingTo(otherPending, exports)) {
        for (let i = 0; i < pending.length; i++) {
          otherPending.push(pending[i]);
        }
      }
    });
  };

  // Defines exports of the module `moduleId` on `exportTo`, an ES module's
  // exports: `names` (as `importedNames` where they differ), or with no `names`
  // every export but `default` that `exportTo` doesn't define (`export *`).
  // Exports that can no longer change are copied, and the rest forwarded with
  // a getter. With `isRedefinition`, `names` are already lazy exports.
  const exportFrom = (
    moduleIdReallyIsNumber: number,
    exportTo: ExportsObject,
    names: unknown,
    importedNames: ?(ReadonlyArray<string> | string),
    isRedefinition: boolean,
  ): void => {
    const source: Exports = metroRequire(moduleIdReallyIsNumber);
    // $FlowFixMe[incompatible-type] `metroRequire` throws for an unknown module
    const module: ModuleDefinition = modules.get(moduleIdReallyIsNumber);
    const isLoaded = !isLoading(moduleIdReallyIsNumber, module);
    // What a loaded module has exported is final, unless it may assign an
    // export again.
    const isFinal = isLoaded && (module.flags & 8) === 0;

    // A loaded module still has exports to come while an `export *` of its own
    // is pending.
    let isComplete = isFinal;
    const pendingByModule = pendingExportAll;
    if (pendingByModule != null) {
      pendingByModule.forEach(pending => {
        if (isExportAllPendingTo(pending, source)) {
          isComplete = false;
          if (!Array.isArray(names)) {
            pending.push(exportTo, source);
          }
        }
      });
    }
    // Every export of a module that assigns its exports itself is a value that
    // can be copied once it has loaded, so there are no accessors to look for.
    const isCopyable = isComplete && (module.flags & 4) !== 0;

    if (Array.isArray(names)) {
      if (isCopyable) {
        const importedFrom = Array.isArray(importedNames)
          ? importedNames
          : names;
        for (let i = 0; i < names.length; i++) {
          defineFinalExport(
            exportTo,
            // $FlowFixMe[incompatible-type] Strings, written by the transformer
            names[i],
            source[importedFrom[i]],
            isRedefinition,
          );
        }
        return;
      }
      for (let i = 0; i < names.length; i++) {
        // $FlowFixMe[incompatible-type] Strings, written by the transformer
        const exported: string = names[i];
        // $FlowFixMe[incompatible-type] Strings, written by the transformer
        const imported: string = Array.isArray(importedNames)
          ? importedNames[i]
          : exported;
        if (imported !== 'default' || (source && source.__esModule)) {
          exportOneFrom(
            exportTo,
            exported,
            source,
            imported,
            isComplete,
            isRedefinition,
          );
        } else if (isLoaded) {
          // The default export of a CommonJS module is its exports.
          defineFinalExport(exportTo, exported, source, isRedefinition);
        } else {
          forward(exportTo, exported, () =>
            metroRequire(moduleIdReallyIsNumber),
          );
        }
      }
      return;
    }

    if (source == null) {
      return;
    }
    if (!isLoaded) {
      let waiting = pendingExportAll;
      if (waiting == null) {
        waiting = pendingExportAll = new Map();
      }
      const pending = waiting.get(moduleIdReallyIsNumber);
      if (pending == null) {
        waiting.set(moduleIdReallyIsNumber, [exportTo, null]);
      } else {
        pending.push(exportTo, null);
      }
    }
    // What has already been exported is final, even with more to come.
    exportAllFrom(exportTo, source, isFinal, isCopyable);
  };

  // Passed to module factories as an eighth argument, to re-export from the
  // module `moduleId`. Takes the calling module's exports and then the names,
  // as `exportFrom`. With the names first, they are lazy exports, unless the
  // module has already loaded: the first read of any of them requires the
  // module and redefines them all as `exportFrom` does. In development, the
  // module's name follows the last argument, so `names` or `importedNames` may
  // be that instead.
  var metroLinkExports: LinkExportsFn = (
    moduleId,
    exportTo,
    names,
    importedNames,
  ) => {
    // $FlowFixMe[incompatible-type] Not exports, so a module ID
    const moduleIdReallyIsNumber: number = moduleId;
    if (Array.isArray(exportTo)) {
      const lazyNames = exportTo;
      // $FlowFixMe[incompatible-type] The calling module's exports follow the names
      const lazyExportTo: ExportsObject = names;
      // Reading the exports of a module that has loaded loads nothing.
      const sourceModule = modules.get(moduleIdReallyIsNumber);
      if (
        sourceModule &&
        sourceModule.isInitialized &&
        !isLoading(moduleIdReallyIsNumber, sourceModule)
      ) {
        exportFrom(
          moduleIdReallyIsNumber,
          lazyExportTo,
          lazyNames,
          importedNames,
          false,
        );
        return;
      }
      const load = () =>
        exportFrom(
          moduleIdReallyIsNumber,
          lazyExportTo,
          lazyNames,
          importedNames,
          true,
        );
      for (let i = 0; i < lazyNames.length; i++) {
        defineLazyExportOf(lazyExportTo, lazyNames[i], load);
      }
      countLinked(lazyExportTo, lazyNames);
    } else {
      exportFrom(moduleIdReallyIsNumber, exportTo, names, importedNames, false);
    }
  };

  // As a module defines it for itself: not enumerable, writable or
  // configurable.
  var ES_MODULE_MARKER: PropertyDescriptor = {value: true};

  if (__DEV__) {
    // The getters of exports that forward to another module's. Fast Refresh
    // doesn't call them: the other module's export may be a CommonJS getter,
    // or a binding that isn't initialized yet.
    var forwardingGetters: WeakSet<() => unknown> = new WeakSet();
  }
}

// #endregion
