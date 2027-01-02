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

import type {PluginEntry, Plugins} from '@babel/core';
import type {File as BabelNodeFile} from '@babel/types';
import type {
  BabelTransformer,
  BabelTransformerArgs,
  CustomTransformOptions,
  TransformProfile,
} from 'metro-babel-transformer';
import type {
  BabelDecodedMap,
  BasicSourceMap,
  FBSourceFunctionMap,
  MetroSourceMapSegmentTuple,
  VlqMap,
} from 'metro-source-map';
import type {
  ImportExportPluginOptions,
  InlinePluginOptions,
  InlineRequiresPluginOptions,
} from 'metro-transform-plugins';
import type {TransformResultDependency} from 'metro/private/DeltaBundler';
import type {AllowOptionalDependencies} from 'metro/private/DeltaBundler/types';
import type {
  DependencyTransformer,
  DynamicRequiresBehavior,
} from 'metro/private/ModuleGraph/worker/collectDependencies';
import type {IRFile} from 'metro/private/ModuleGraph/worker/visitDependencyUses';

import * as assetTransformer from './utils/assetTransformer';
import getMinifier from './utils/getMinifier';
import {transformFromAstSync, traverse} from '@babel/core';
import generate from '@babel/generator';
import * as babylon from '@babel/parser';
import * as types from '@babel/types';
import {decode as decodeMappings} from '@jridgewell/sourcemap-codec';
import {stableHash} from 'metro-cache';
import {getCacheKey as metroGetCacheKey} from 'metro-cache-key';
import {
  functionMapBabelPlugin,
  vlqMapFromBabelDecodedMap,
  vlqMapFromTuples,
} from 'metro-source-map';
import metroTransformPlugins from 'metro-transform-plugins';
import {
  METRO_BABEL_RUNTIME_MODULE_NAME,
  getMetroBabelRuntimePackageJsonPath,
  getMetroBabelRuntimeVersion,
} from 'metro/private/lib/metroBabelRuntime';
import {RESERVED_STRING} from 'metro/private/lib/reservedString';
import collectDependencies from 'metro/private/ModuleGraph/worker/collectDependencies';
import {
  canDefineESModuleInterop,
  definesESModuleInterop,
} from 'metro/private/ModuleGraph/worker/esmClassification';
import generateImportNames from 'metro/private/ModuleGraph/worker/generateImportNames';
import {
  importLocationsPlugin,
  locToKey,
} from 'metro/private/ModuleGraph/worker/importLocationsPlugin';
import * as JsFileWrapping from 'metro/private/ModuleGraph/worker/JsFileWrapping';
import nullthrows from 'nullthrows';

const InternalInvalidRequireCallError =
  collectDependencies.InvalidRequireCallError;

type MinifierConfig = Readonly<{[key: string]: unknown, ...}>;

export type MinifierOptions = {
  code: string,
  map: ?BasicSourceMap,
  filename: string,
  reserved: ReadonlyArray<string>,
  config: MinifierConfig,
  ...
};

export type MinifierResult = {
  code: string,
  /**
   * @deprecated Return `decodedMap` instead. Only read if `decodedMap` is
   * missing, and will be removed.
   */
  readonly map?: BasicSourceMap,
  // The minified code's source map, decoded, composed with the input `map`.
  readonly decodedMap?: ?BabelDecodedMap,
  ...
};

export type Minifier = (
  opts: MinifierOptions,
) => MinifierResult | Promise<MinifierResult>;

export type Type = 'script' | 'module' | 'asset';

/**
 * A module listed in `unstable_moduleIRAnalyzers`. `analyze` reads a wrapped
 * module, for example with `visitDependencyUses`, and returns JSON-serializable
 * data, which is cached with the transform result. It must not change the AST,
 * and its result must depend only on its input.
 */
export type ModuleIRAnalyzer = Readonly<{
  analyze: (file: IRFile) => unknown,
}>;

export type JsTransformerConfig = Readonly<{
  assetPlugins: ReadonlyArray<string>,
  assetRegistryPath: string,
  asyncRequireModulePath: string,
  babelTransformerPath: string,
  dynamicDepsInPackages: DynamicRequiresBehavior,
  enableBabelRCLookup: boolean,
  enableBabelRuntime: boolean | string,
  globalPrefix: string,
  hermesParser: boolean,
  minifierConfig: MinifierConfig,
  minifierPath: string,
  optimizationSizeLimit: number,
  publicPath: string,
  allowOptionalDependencies: AllowOptionalDependencies,
  unstable_dependencyMapReservedName: ?string,
  unstable_disableModuleWrapping: boolean,
  unstable_disableNormalizePseudoGlobals: boolean,
  unstable_compactOutput: boolean,
  /** Skip cloning the AST before the main Babel pass. */
  unstable_disableInputAstCloning?: boolean,
  /** Enable `require.context` statements which can be used to import multiple files in a directory. */
  unstable_allowRequireContext: boolean,
  /** With inlineRequires, enable a module-scope memo var and inline as (v || v=require('foo')) */
  unstable_memoizeInlineRequires?: boolean,
  /** With inlineRequires, do not memoize these module specifiers */
  unstable_nonMemoizedInlineRequires?: ReadonlyArray<string>,
  /** Enable tree shaking (production only). Preserves ESM syntax for deferred finalization. */
  unstable_treeShake?: boolean,
  /** Set by Metro from `resolver.unstable_allowVirtualModules`, overriding any configured value. */
  unstable_supportsInlineModules?: boolean,
  /**
   * Modules (paths or package names) that analyze each JS module's code once
   * it is wrapped, keyed by the name their results are stored under in the
   * output's `unstable_moduleIRAnalysis`.
   */
  unstable_moduleIRAnalyzers?: Readonly<{[name: string]: string}>,
}>;

export type {CustomTransformOptions} from 'metro-babel-transformer';

export type JsTransformOptions = Readonly<{
  customTransformOptions?: CustomTransformOptions,
  dev: boolean,
  experimentalImportSupport?: boolean,
  inlinePlatform: boolean,
  inlineRequires: boolean,
  minify: boolean,
  nonInlinedRequires?: ReadonlyArray<string>,
  platform: ?string,
  type: Type,
  unstable_liveBindings?: boolean,
  unstable_memoizeInlineRequires?: boolean,
  unstable_nonMemoizedInlineRequires?: ReadonlyArray<string>,
  unstable_staticHermesOptimizedRequire?: boolean,
  unstable_transformProfile: TransformProfile,
  /** Enable tree shaking (production only, forced false in dev). */
  unstable_treeShake?: boolean,
}>;

opaque type AbsolutePath = string;
opaque type ProjectRelativePath = string;

type BaseFile = Readonly<{
  code: string,
  filename: ProjectRelativePath,
  inputFileSize: number,
}>;

type AssetFile = Readonly<{
  ...BaseFile,
  type: 'asset',
}>;

type JSFileType = 'js/script' | 'js/module' | 'js/module/asset';

type JSFile = Readonly<{
  ...BaseFile,
  ast?: ?BabelNodeFile,
  type: JSFileType,
  functionMap: FBSourceFunctionMap | null,
  unstable_importDeclarationLocs?: ?ReadonlySet<string>,
}>;

export type ESModuleFile = Readonly<{
  ast: BabelNodeFile,
  code: string,
  filename: string,
  functionMap: FBSourceFunctionMap | null,
  type: JSFileType,
  unstable_importDeclarationLocs?: ?ReadonlySet<string>,
  ...
}>;

type JSONFile = {
  ...BaseFile,
  type: Type,
};

type TransformationContext = Readonly<{
  assetUrlPath: ?string,
  config: JsTransformerConfig,
  projectRoot: AbsolutePath,
  options: JsTransformOptions,
}>;

export type JsOutput = Readonly<{
  data: Readonly<{
    code: string,
    lineCount: number,
    map: VlqMap,
    functionMap: ?FBSourceFunctionMap,
    // Whether the module's exports have a truthy `__esModule` at runtime, i.e.
    // whether the runtime interop helpers treat it as an ES module. Unset when
    // that can't be determined statically.
    isESModule?: boolean,
    // Assets only: the URL path the code was generated with. A temporary
    // migration helper, to be removed.
    unstable_assetUrlPath?: string,
    // JS modules only, with `unstable_moduleIRAnalyzers`: each analyzer's
    // result, by name.
    unstable_moduleIRAnalysis?: Readonly<{[name: string]: unknown}>,
  }>,
  type: JSFileType,
}>;

type ExportBinding =
  | {type: 'named', name: string, localName: string}
  | {type: 'default', localName: ?string}
  | {type: 'reExportNamed', name: string, as: string, source: string}
  | {type: 'reExportAll', source: string}
  | {type: 'reExportNamespace', as: string, source: string};

export type ModuleSyntaxMeta = {
  exports: ReadonlyArray<ExportBinding>,
  isESModule: boolean,
  directExportNames: ReadonlyArray<string>,
  dependencyMapName?: string,
  // Set if the module's requires are inlined.
  inlineRequires?: Readonly<{
    ignoredRequires?: ReadonlyArray<string>,
    memoizeCalls: boolean,
    nonMemoizedModules?: ReadonlyArray<string>,
  }>,
  parserPlugins: ReadonlyArray<string | [string, unknown]>,
};

function moduleName(node: types.Identifier | types.StringLiteral): string {
  return node.type === 'StringLiteral' ? node.value : node.name;
}

function collectModuleSyntaxMeta(
  ast: BabelNodeFile,
  parserPlugins: ReadonlyArray<string | [string, unknown]>,
): ModuleSyntaxMeta {
  const exportBindings: Array<ExportBinding> = [];
  const directExportNames: Set<string> = new Set();
  let isESModule = false;

  for (const node of ast.program.body) {
    if (node.type === 'ImportDeclaration') {
      if (node.importKind !== 'type' && node.importKind !== 'typeof') {
        isESModule = true;
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      isESModule = true;
      const decl = node.declaration;
      const localName =
        decl.type === 'ClassDeclaration' || decl.type === 'FunctionDeclaration'
          ? (decl.id?.name ?? null)
          : null;
      exportBindings.push({type: 'default', localName});
      directExportNames.add('default');
    } else if (node.type === 'ExportNamedDeclaration') {
      if (node.exportKind === 'type') {
        continue;
      }
      isESModule = true;
      const source = node.source?.value;
      if (source != null) {
        for (const spec of node.specifiers ?? []) {
          if (spec.type === 'ExportNamespaceSpecifier') {
            const name = moduleName(spec.exported);
            exportBindings.push({
              type: 'reExportNamespace',
              as: name,
              source,
            });
            directExportNames.add(name);
            continue;
          }
          if (spec.type !== 'ExportSpecifier') {
            continue;
          }
          exportBindings.push({
            type: 'reExportNamed',
            name: moduleName(spec.local),
            as: moduleName(spec.exported),
            source,
          });
        }
      } else if (node.declaration) {
        for (const name of Object.keys(
          types.getOuterBindingIdentifiers(node.declaration),
        )) {
          exportBindings.push({type: 'named', name, localName: name});
          directExportNames.add(name);
        }
      } else {
        for (const spec of node.specifiers ?? []) {
          if (spec.type !== 'ExportSpecifier') {
            continue;
          }
          const name = moduleName(spec.exported);
          exportBindings.push({
            type: 'named',
            name,
            localName: moduleName(spec.local),
          });
          directExportNames.add(name);
        }
      }
    } else if (node.type === 'ExportAllDeclaration') {
      if (node.exportKind === 'type') {
        continue;
      }
      isESModule = true;
      exportBindings.push({
        type: 'reExportAll',
        source: node.source.value,
      });
    }
  }

  return {
    exports: exportBindings,
    isESModule,
    directExportNames: [...directExportNames],
    parserPlugins,
  };
}

type TransformResponse = Readonly<{
  dependencies: ReadonlyArray<TransformResultDependency>,
  output: ReadonlyArray<JsOutput>,
  moduleSyntax?: ModuleSyntaxMeta,
}>;

function getDynamicDepsBehavior(
  inPackages: DynamicRequiresBehavior,
  filename: string,
): DynamicRequiresBehavior {
  switch (inPackages) {
    case 'reject':
      return 'reject';
    case 'throwAtRuntime':
      const isPackage = /(?:^|[/\\])node_modules[/\\]/.test(filename);
      return isPackage ? inPackages : 'reject';
    default:
      inPackages as empty;
      throw new Error(
        `invalid value for dynamic deps behavior: \`${inPackages}\``,
      );
  }
}

const minifyCode = async (
  config: Readonly<{
    minifierPath: string,
    minifierConfig: MinifierConfig,
    ...
  }>,
  filename: string,
  code: string,
  map: ?BasicSourceMap,
  reserved?: ReadonlyArray<string> = [],
): Promise<{
  code: string,
  lineCount: number,
  map: VlqMap,
}> => {
  const minify = getMinifier(config.minifierPath);

  try {
    const minified = await minify({
      code,
      config: config.minifierConfig,
      filename,
      map,
      reserved,
    });

    const {lineCount, lastLineColumn} = countLines(minified.code);
    return {
      code: minified.code,
      lineCount,
      map: vlqMapFromBabelDecodedMap(
        getDecodedMap(minified) ?? {mappings: [], names: []},
        [lineCount, lastLineColumn],
      ),
    };
  } catch (error) {
    if (error.constructor.name === 'JS_Parse_Error') {
      throw new Error(
        `${error.message} in file ${filename} at ${error.line}:${error.col}`,
      );
    }

    throw error;
  }
};

// A minifier may return its map already decoded, which saves decoding it here.
function getDecodedMap(minified: MinifierResult): ?BabelDecodedMap {
  if (minified.decodedMap != null) {
    return minified.decodedMap;
  }
  const {map} = minified;
  if (map != null) {
    return {mappings: decodeMappings(map.mappings), names: map.names};
  }
  return null;
}

const disabledDependencyTransformer: DependencyTransformer = {
  transformIllegalDynamicRequire: () => void 0,
  transformImportCall: () => void 0,
  transformImportMaybeSyncCall: () => void 0,
  transformPrefetch: () => void 0,
  transformSyncRequire: () => void 0,
};

class InvalidRequireCallError extends Error {
  innerError: InternalInvalidRequireCallError;
  filename: string;

  constructor(innerError: InternalInvalidRequireCallError, filename: string) {
    super(`${filename}:${innerError.message}`);
    this.innerError = innerError;
    this.filename = filename;
  }
}

// Add "use strict" if the file was parsed as a module, and the directive did
// not exist yet.
function addUseStrictDirective(ast: BabelNodeFile): void {
  const {directives} = ast.program;

  if (
    ast.program.sourceType === 'module' &&
    directives != null &&
    directives.findIndex(d => d.value.value === 'use strict') === -1
  ) {
    directives.push(types.directive(types.directiveLiteral('use strict')));
  }
}

/**
 * The first tree shaking pass. Collects dependencies without lowering `import`
 * and `export`, so that `finalizeModule` can do so once Metro knows which
 * exports are used. Returns null if the file isn't an ES module.
 *
 * Exported for custom workers that run Babel themselves.
 */
export function unstable_transformESModule(
  file: ESModuleFile,
  config: JsTransformerConfig,
  options: JsTransformOptions,
): ?TransformResponse {
  const {ast} = file;
  if (ast.program.sourceType !== 'module') {
    return null;
  }

  const parserPlugins = getParserPluginsForFile(file.filename);
  const moduleSyntax = collectModuleSyntaxMeta(ast, parserPlugins);
  if (!moduleSyntax.isESModule) {
    return null;
  }

  const {importDefault, importAll} = generateImportNames(ast);
  addUseStrictDirective(ast);

  const esmPlugins: Array<PluginEntry> = [];

  const inlineRequires = options.inlineRequires
    ? {
        ignoredRequires: options.nonInlinedRequires,
        memoizeCalls: Boolean(
          options.customTransformOptions?.unstable_memoizeInlineRequires ??
          options.unstable_memoizeInlineRequires,
        ),
        nonMemoizedModules: options.unstable_nonMemoizedInlineRequires,
      }
    : null;
  if (inlineRequires != null) {
    esmPlugins.push([
      metroTransformPlugins.inlineRequiresPlugin,
      {
        ...inlineRequires,
        inlineableCalls: [importDefault, importAll],
      } as InlineRequiresPluginOptions,
    ]);
  }

  esmPlugins.push([
    metroTransformPlugins.inlinePlugin,
    {
      dev: options.dev,
      inlinePlatform: options.inlinePlatform,
      isWrapped: false,
      // $FlowFixMe[incompatible-type] expects a string if inlinePlatform
      platform: options.platform,
    } as InlinePluginOptions,
  ]);

  let esmAst = nullthrows(
    transformFromAstSync(ast, '', {
      ast: true,
      babelrc: false,
      cloneInputAst: true,
      code: false,
      comments: true,
      configFile: false,
      filename: file.filename,
      plugins: esmPlugins,
      sourceMaps: false,
    }).ast,
  );

  if (!options.dev) {
    esmAst = nullthrows(
      transformFromAstSync(esmAst, '', {
        ast: true,
        babelrc: false,
        cloneInputAst: false,
        code: false,
        comments: true,
        configFile: false,
        filename: file.filename,
        plugins: [metroTransformPlugins.constantFoldingPlugin],
        sourceMaps: false,
      }).ast,
    );
  }

  const importDeclarationLocs = file.unstable_importDeclarationLocs ?? null;
  const collectOpts = {
    analyzeImportUsage: true,
    allowOptionalDependencies: config.allowOptionalDependencies,
    asyncRequireModulePath: config.asyncRequireModulePath,
    dependencyMapName: config.unstable_dependencyMapReservedName,
    dynamicRequires: getDynamicDepsBehavior(
      config.dynamicDepsInPackages,
      file.filename,
    ),
    inlineableCalls: [importDefault, importAll],
    keepRequireNames: options.dev,
    unstable_allowRequireContext: config.unstable_allowRequireContext,
    unstable_isESMImportAtSource:
      importDeclarationLocs != null
        ? (loc: BabelSourceLocation) => importDeclarationLocs.has(locToKey(loc))
        : null,
  };
  let esmDependencies;
  let dependencyMapName;
  try {
    ({
      ast: esmAst,
      dependencies: esmDependencies,
      dependencyMapName,
    } = collectDependencies(esmAst, collectOpts));
  } catch (error) {
    if (error instanceof InternalInvalidRequireCallError) {
      throw new InvalidRequireCallError(error, file.filename);
    }
    throw error;
  }

  const esmResult = generate(
    esmAst,
    {
      comments: true,
      compact: false,
      filename: file.filename,
      retainLines: false,
      sourceFileName: file.filename,
      sourceMaps: true,
    },
    file.code,
  );

  const esmCode = esmResult.code;
  const {lineCount, lastLineColumn} = countLines(esmCode);
  const esmMap = vlqMapFromBabelDecodedMap(
    esmResult.decodedMap ?? {mappings: [], names: []},
    [lineCount, lastLineColumn],
  );

  return {
    dependencies: esmDependencies,
    output: [
      {
        data: {
          code: esmCode,
          functionMap: file.functionMap,
          lineCount,
          map: esmMap,
        },
        type: file.type,
      },
    ],
    moduleSyntax: {
      ...moduleSyntax,
      dependencyMapName,
      ...(inlineRequires != null ? {inlineRequires} : null),
    },
  };
}

async function transformJS(
  file: JSFile,
  {config, options, projectRoot}: TransformationContext,
): Promise<TransformResponse> {
  // Transformers can output null ASTs (if they ignore the file). In that case
  // we need to parse the module source code to get their AST.
  let ast = file.ast ?? babylon.parse(file.code, {sourceType: 'unambiguous'});

  if (options.unstable_treeShake === true && file.type !== 'js/script') {
    const response = unstable_transformESModule(
      {...file, ast},
      config,
      options,
    );
    if (response != null) {
      return response;
    }
  }

  const {importDefault, importAll} = generateImportNames(ast);

  addUseStrictDirective(ast);

  const plugins: Array<PluginEntry> = [];

  if (options.experimentalImportSupport === true) {
    plugins.push([
      metroTransformPlugins.importExportPlugin,
      {
        importAll,
        importDefault,
        liveBindings: options.unstable_liveBindings === true,
        resolve: false,
      } as ImportExportPluginOptions,
    ]);
  }

  if (options.inlineRequires) {
    plugins.push([
      metroTransformPlugins.inlineRequiresPlugin,
      {
        ignoredRequires: options.nonInlinedRequires,
        inlineableCalls: [importDefault, importAll],
        memoizeCalls:
          // $FlowFixMe[incompatible-type] is this always (?boolean)?
          options.customTransformOptions?.unstable_memoizeInlineRequires ??
          options.unstable_memoizeInlineRequires,
        nonMemoizedModules: options.unstable_nonMemoizedInlineRequires,
      } as InlineRequiresPluginOptions,
    ]);
  }

  plugins.push([
    metroTransformPlugins.inlinePlugin,
    {
      dev: options.dev,
      inlinePlatform: options.inlinePlatform,
      isWrapped: false,
      // $FlowFixMe[incompatible-type] expects a string if inlinePlatform
      platform: options.platform,
    } as InlinePluginOptions,
  ]);

  ast = nullthrows(
    transformFromAstSync(ast, '', {
      ast: true,
      babelrc: false,
      // Not-Cloning the input AST here should be safe because other code paths above this call
      // are mutating the AST as well and no code is depending on the original AST.
      // However, switching the flag to false caused issues with ES Modules if `experimentalImportSupport` isn't used https://github.com/react/metro/issues/641
      // either because one of the plugins is doing something funky or Babel messes up some caches.
      // Make sure to test the above mentioned case before flipping the flag back to false.
      cloneInputAst: config.unstable_disableInputAstCloning !== true,
      code: false,
      comments: true,
      configFile: false,
      filename: file.filename,
      plugins,
      sourceMaps: false,
    }).ast,
  );

  if (!options.dev) {
    // Run the constant folding plugin in its own pass, avoiding race conditions
    // with other plugins that have exit() visitors on Program (e.g. the ESM
    // transform).
    if (config.unstable_disableInputAstCloning === true) {
      // Babel reuses scopes cached by earlier passes over the same uncloned
      // AST, so constant folding would strip functions those passes started
      // using (https://github.com/react/metro/issues/641).
      traverse.cache.clearScope();
    }
    ast = nullthrows(
      transformFromAstSync(ast, '', {
        ast: true,
        babelrc: false,
        cloneInputAst: false,
        code: false,
        comments: true,
        configFile: false,
        filename: file.filename,
        plugins: [metroTransformPlugins.constantFoldingPlugin],
        sourceMaps: false,
      }).ast,
    );
  }

  let dependencyMapName = '';
  let dependencies;
  let isESModule: ?boolean;
  let wrappedAst;

  // If the module to transform is a script (meaning that is not part of the
  // dependency graph and its code will just be prepended to the bundle modules),
  // we need to wrap it differently than a commonJS module (also, scripts do
  // not have dependencies).
  if (file.type === 'js/script') {
    dependencies = [];
    wrappedAst = JsFileWrapping.wrapPolyfill(ast);
  } else {
    try {
      const importDeclarationLocs = file.unstable_importDeclarationLocs ?? null;
      const opts = {
        allowOptionalDependencies: config.allowOptionalDependencies,
        asyncRequireModulePath: config.asyncRequireModulePath,
        dependencyMapName: config.unstable_dependencyMapReservedName,
        dependencyTransformer:
          config.unstable_disableModuleWrapping === true
            ? disabledDependencyTransformer
            : undefined,
        dynamicRequires: getDynamicDepsBehavior(
          config.dynamicDepsInPackages,
          file.filename,
        ),
        inlineableCalls: [importDefault, importAll],
        keepRequireNames: options.dev,
        unstable_allowRequireContext: config.unstable_allowRequireContext,
        unstable_isESMImportAtSource:
          importDeclarationLocs != null
            ? (loc: BabelSourceLocation) =>
                importDeclarationLocs.has(locToKey(loc))
            : null,
      };
      ({ast, dependencies, dependencyMapName} = collectDependencies(ast, opts));
      // A module with dependencies may re-export an ES module wholesale, e.g.
      // `module.exports = require('./esm')`, so only a module without them can
      // be ruled out.
      if (definesESModuleInterop(ast)) {
        isESModule = true;
      } else if (dependencies.length === 0 && !canDefineESModuleInterop(ast)) {
        isESModule = false;
      }
    } catch (error) {
      if (error instanceof InternalInvalidRequireCallError) {
        throw new InvalidRequireCallError(error, file.filename);
      }
      throw error;
    }

    if (config.unstable_disableModuleWrapping === true) {
      wrappedAst = ast;
    } else {
      ({ast: wrappedAst} = JsFileWrapping.wrapModule(
        ast,
        importDefault,
        importAll,
        dependencyMapName,
        config.globalPrefix,
        {
          unstable_useStaticHermesModuleFactory: Boolean(
            options.customTransformOptions
              ?.unstable_staticHermesOptimizedRequire,
          ),
        },
      ));
    }
  }

  const moduleIRAnalysis =
    file.type === 'js/module' && config.unstable_disableModuleWrapping !== true
      ? analyzeModuleIR(config, {
          ast: wrappedAst,
          dependencies,
          sourceCode: file.code,
          globalPrefix: config.globalPrefix,
        })
      : null;

  const minify =
    options.minify &&
    options.unstable_transformProfile !== 'hermes-canary' &&
    options.unstable_transformProfile !== 'hermes-stable';

  const reserved = [];
  if (config.unstable_dependencyMapReservedName != null) {
    reserved.push(config.unstable_dependencyMapReservedName);
  }
  if (
    minify &&
    file.inputFileSize <= config.optimizationSizeLimit &&
    !config.unstable_disableNormalizePseudoGlobals
  ) {
    reserved.push(
      ...metroTransformPlugins.normalizePseudoGlobals(wrappedAst, {
        reservedNames: reserved,
      }),
    );
  }

  const result = generate(
    wrappedAst,
    {
      comments: true,
      compact: config.unstable_compactOutput,
      filename: file.filename,
      retainLines: false,
      sourceFileName: file.filename,
      sourceMaps: true,
    },
    file.code,
  );

  let code = result.code;
  let map: VlqMap;
  let lineCount: number;

  if (minify) {
    ({code, lineCount, map} = await minifyCode(
      config,
      file.filename,
      result.code,
      result.map,
      reserved,
    ));
  } else {
    // Dominant path (e.g. Hermes, which doesn't minify): encode the compact VLQ
    // map straight from Babel's eagerly-computed decoded map, never
    // materialising tuples.
    const {lineCount: lines, lastLineColumn} = countLines(code);
    lineCount = lines;
    map = vlqMapFromBabelDecodedMap(
      result.decodedMap ?? {mappings: [], names: []},
      [lines, lastLineColumn],
    );
  }

  const output: Array<JsOutput> = [
    {
      data: {
        code,
        functionMap: file.functionMap,
        lineCount,
        map,
        // $FlowFixMe[exponential-spread] two optional properties are only four cases
        ...(isESModule != null ? {isESModule} : null),
        ...(moduleIRAnalysis != null
          ? {unstable_moduleIRAnalysis: moduleIRAnalysis}
          : null),
      },
      type: file.type,
    },
  ];

  return {
    dependencies,
    output,
  };
}

// Runs `unstable_moduleIRAnalyzers` on a wrapped module, before code
// generation, so they read the AST the worker already has.
function analyzeModuleIR(
  config: JsTransformerConfig,
  file: IRFile,
): ?{[name: string]: unknown} {
  const analyzers = config.unstable_moduleIRAnalyzers;
  if (analyzers == null) {
    return null;
  }
  const analysis: {[name: string]: unknown} = {};
  for (const name of Object.keys(analyzers)) {
    // $FlowFixMe[unsupported-syntax] dynamic require
    const analyzer = require(analyzers[name]) as ModuleIRAnalyzer;
    analysis[name] = analyzer.analyze(file);
  }
  return analysis;
}

/**
 * Transforms an asset file
 */
async function transformAsset(
  file: AssetFile,
  context: TransformationContext,
): Promise<TransformResponse> {
  const {assetRegistryPath, assetPlugins} = context.config;
  const urlPath = context.assetUrlPath ?? file.filename;

  const result = await assetTransformer.transform(
    getBabelTransformArgs(file, context),
    assetRegistryPath,
    assetPlugins,
    urlPath,
  );

  const jsFile = {
    ...file,
    ast: result.ast,
    functionMap: null,
    type: 'js/module/asset' as const,
  };

  const response = await transformJS(jsFile, context);
  return {
    ...response,
    output: response.output.map(output => ({
      ...output,
      data: {...output.data, unstable_assetUrlPath: urlPath},
    })),
  };
}

/**
 * Transforms a JavaScript file with Babel before processing the file with
 * the generic JavaScript transformation.
 */
async function transformJSWithBabel(
  file: JSFile,
  context: TransformationContext,
): Promise<TransformResponse> {
  const {babelTransformerPath} = context.config;
  // $FlowFixMe[unsupported-syntax] dynamic require
  const mod = require(babelTransformerPath);
  const transformer: BabelTransformer =
    mod.__esModule === true && 'default' in mod ? mod.default : mod;

  const transformResult = await transformer.transform(
    getBabelTransformArgs(file, context, [
      // functionMapBabelPlugin populates metadata.metro.functionMap
      functionMapBabelPlugin,
      // importLocationsPlugin populates metadata.metro.unstable_importDeclarationLocs
      importLocationsPlugin,
    ]),
  );

  const jsFile: JSFile = {
    ...file,
    ast: transformResult.ast,
    functionMap: transformResult.metadata?.metro?.functionMap ?? null,
    unstable_importDeclarationLocs:
      transformResult.metadata?.metro?.unstable_importDeclarationLocs,
  };

  return await transformJS(jsFile, context);
}

async function transformJSON(
  file: JSONFile,
  {options, config, projectRoot}: TransformationContext,
): Promise<TransformResponse> {
  let code =
    config.unstable_disableModuleWrapping === true
      ? JsFileWrapping.jsonToCommonJS(file.code)
      : JsFileWrapping.wrapJson(
          file.code,
          config.globalPrefix,
          Boolean(
            options.customTransformOptions
              ?.unstable_staticHermesOptimizedRequire,
          ),
        );
  let map: VlqMap;
  let lineCount: number;

  // TODO: When we can reuse transformJS for JSON, we should not derive `minify` separately.
  const minify =
    options.minify &&
    options.unstable_transformProfile !== 'hermes-canary' &&
    options.unstable_transformProfile !== 'hermes-stable';

  if (minify) {
    // The wrapped JSON has no mappings of its own, so the minified code maps
    // to nothing.
    ({map, code, lineCount} = await minifyCode(config, file.filename, code, {
      version: 3,
      sources: [file.filename],
      sourcesContent: [file.code],
      names: [],
      mappings: '',
    }));
  } else {
    let tuples: Array<MetroSourceMapSegmentTuple>;
    ({lineCount, map: tuples} = countLinesAndTerminateMap(code, []));
    map = vlqMapFromTuples(tuples);
  }

  let jsType: JSFileType;

  if (file.type === 'asset') {
    jsType = 'js/module/asset';
  } else if (file.type === 'script') {
    jsType = 'js/script';
  } else {
    jsType = 'js/module';
  }

  const output: Array<JsOutput> = [
    {
      data: {
        code,
        functionMap: null,
        lineCount,
        map,
        ...(jsonDefinesESModuleInterop(file.code) ? null : {isESModule: false}),
      },
      type: jsType,
    },
  ];

  return {
    dependencies: [],
    output,
  };
}

// Conservative: unparseable JSON counts as possibly defining the marker.
function jsonDefinesESModuleInterop(source: string): boolean {
  try {
    const value: unknown = JSON.parse(
      source.charCodeAt(0) === 0xfeff ? source.slice(1) : source,
    );
    return (
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Boolean(value.__esModule)
    );
  } catch {
    return true;
  }
}

function getBabelTransformArgs(
  file: Readonly<{filename: ProjectRelativePath, code: string, ...}>,
  {options, config, projectRoot}: TransformationContext,
  plugins?: Plugins = [],
): BabelTransformerArgs {
  const {inlineRequires: _, ...babelTransformerOptions} = options;
  return {
    filename: file.filename, // System-separated, project-root-relative
    options: {
      ...babelTransformerOptions,
      ...(config.enableBabelRuntime === true
        ? {
            babelRuntimeModuleName: METRO_BABEL_RUNTIME_MODULE_NAME,
            babelRuntimeVersion: getMetroBabelRuntimeVersion(),
          }
        : null),
      supportsInlineModules: config.unstable_supportsInlineModules === true,
      enableBabelRCLookup: config.enableBabelRCLookup,
      enableBabelRuntime: config.enableBabelRuntime,
      globalPrefix: config.globalPrefix,
      hermesParser: config.hermesParser,
      projectRoot,
      publicPath: config.publicPath,
    },
    plugins,
    src: file.code,
  };
}

export const transform = async (
  config: JsTransformerConfig,
  projectRoot: string,
  projectRelativePath: string,
  data: Buffer,
  options: JsTransformOptions,
  // The asset's path relative to the asset server root (`publicPath`), as
  // clients will request it. Computed by Metro for assets only, and passed
  // separately from the options so that it is not spread into
  // BabelTransformerArgs.
  assetUrlPath?: string,
): Promise<TransformResponse> => {
  const context: TransformationContext = {
    assetUrlPath,
    config,
    options,
    projectRoot,
  };
  const sourceCode = data.toString('utf8');
  const isJSON = projectRelativePath.endsWith('.json');

  if (options.type === 'asset' && !isJSON) {
    const file: AssetFile = {
      code: sourceCode,
      filename: projectRelativePath,
      inputFileSize: data.length,
      type: options.type,
    };

    return await transformAsset(file, context);
  }

  // The contents of an asset do not reach the bundle, so they cannot conflict
  // with a placeholder in generated code.
  const reservedStrings = [RESERVED_STRING];
  if (config.unstable_dependencyMapReservedName != null) {
    reservedStrings.push(config.unstable_dependencyMapReservedName);
  }
  for (const reservedString of reservedStrings) {
    const position = sourceCode.indexOf(reservedString);
    if (position > -1) {
      throw new SyntaxError(
        'Source code contains the reserved string `' +
          reservedString +
          '` at character offset ' +
          position,
      );
    }
  }

  if (isJSON) {
    const jsonFile: JSONFile = {
      code: sourceCode,
      filename: projectRelativePath,
      inputFileSize: data.length,
      type: options.type,
    };

    return await transformJSON(jsonFile, context);
  }

  const file: JSFile = {
    code: sourceCode,
    filename: projectRelativePath,
    functionMap: null,
    inputFileSize: data.length,
    type: options.type === 'script' ? 'js/script' : 'js/module',
  };

  return await transformJSWithBabel(file, context);
};

export type UsedExports =
  | {type: 'all'}
  | {type: 'named', names: ReadonlyArray<string>}
  | {type: 'none'};

export type FinalizeOptions = Readonly<{
  usedExports: UsedExports,
  filename: string,
  sourceMap?: VlqMap,
  // The names used through each `export *` source, with unused sources omitted.
  // Null if they aren't known.
  reexportDemandBySource: ?{[sourceLiteral: string]: ReadonlyArray<string>},
  dependencyMapName: string,
  esmDependencyIndices?: Readonly<{[source: string]: number}>,
  liveBindings?: boolean,
  compact?: boolean,
  globalPrefix: string,
  minify: boolean,
  minifierPath: string,
  minifierConfig: MinifierConfig,
  dev: boolean,
  eliminatedReexportSources: {[sourceLiteral: string]: true},
  parserPlugins: ReadonlyArray<string | [string, unknown]>,
}>;

export type FinalizePlugins = Readonly<{
  /**
   * Replaces Metro's import/export plugin, for custom workers that lower other
   * modules with their own. Receives the same options as Metro's plugin.
   */
  unstable_importExportPlugin?: PluginEntry,
}>;

export type FinalizedOutput = {
  code: string,
  map: VlqMap,
  lineCount: number,
};

function getParserPluginsForFile(
  filename: string,
): ReadonlyArray<string | [string, unknown]> {
  if (filename.endsWith('.ts')) {
    return ['typescript'];
  }
  if (filename.endsWith('.tsx')) {
    return ['typescript', 'jsx'];
  }
  if (filename.endsWith('.jsx')) {
    return ['flow', 'jsx'];
  }
  return ['flow', 'jsx'];
}

/**
 * Strip the `export` keyword from unused export declarations in an ESM AST.
 * Conservative by design:
 *  - Named declarations: keep the declaration, only remove `export` keyword.
 *  - Re-exports with alive target: downgrade to `import 'x'` (Invariant #8).
 *  - Re-exports with eliminated target: remove entirely (Invariant #11).
 *  - `export *` is narrowed only when per-source demand is provably unambiguous.
 */
function stripUnusedExports(
  ast: BabelNodeFile,
  moduleSyntax: ModuleSyntaxMeta,
  usedExports: UsedExports,
  eliminatedReexportSources: {[sourceLiteral: string]: true},
  reexportDemandBySource: ?{[sourceLiteral: string]: ReadonlyArray<string>},
): BabelNodeFile {
  const usedNames: Set<string> = new Set(
    usedExports.type === 'named' ? usedExports.names : [],
  );
  const directExportNames = new Set(moduleSyntax.directExportNames);
  const unusedDeclarations = new Set<string>();
  let hasDirectEval = false;

  traverse(ast, {
    CallExpression(path) {
      if (types.isIdentifier(path.node.callee, {name: 'eval'})) {
        hasDirectEval = true;
      }
    },

    ExportDefaultDeclaration(path: $FlowFixMe) {
      if (!usedNames.has('default')) {
        const decl = path.node.declaration;
        if (
          decl.type === 'FunctionDeclaration' ||
          decl.type === 'ClassDeclaration'
        ) {
          if (decl.id != null) {
            if (decl.type === 'FunctionDeclaration') {
              unusedDeclarations.add(decl.id.name);
            }
            path.replaceWith(decl);
          } else if (decl.type === 'FunctionDeclaration') {
            path.remove();
          }
        } else {
          path.replaceWith(types.expressionStatement(decl));
        }
      }
    },

    ExportNamedDeclaration(path: $FlowFixMe) {
      if (path.node.source != null) {
        const sourceName: string = path.node.source.value;
        const keptSpecifiers = path.node.specifiers.filter(
          (spec: $FlowFixMe) => {
            const exported =
              spec.exported.type === 'StringLiteral'
                ? spec.exported.value
                : spec.exported.name;
            return usedNames.has(exported);
          },
        );
        if (keptSpecifiers.length === 0) {
          if (eliminatedReexportSources[sourceName] === true) {
            path.remove();
          } else {
            path.replaceWith(types.importDeclaration([], path.node.source));
          }
        } else {
          path.node.specifiers = keptSpecifiers;
        }
      } else if (path.node.declaration != null) {
        const decl = path.node.declaration;
        const names = Object.keys(types.getOuterBindingIdentifiers(decl));
        const anyUsed = names.some((name: string) => usedNames.has(name));
        if (!anyUsed) {
          for (const name of names) {
            unusedDeclarations.add(name);
          }
          path.replaceWith(decl);
        }
      } else {
        const keptSpecifiers = path.node.specifiers.filter(
          (spec: $FlowFixMe) => {
            const exported =
              spec.exported.type === 'StringLiteral'
                ? spec.exported.value
                : spec.exported.name;
            if (usedNames.has(exported)) {
              return true;
            }
            if (
              spec.type === 'ExportSpecifier' &&
              spec.local.type === 'Identifier'
            ) {
              unusedDeclarations.add(spec.local.name);
            }
            return false;
          },
        );
        if (keptSpecifiers.length === 0) {
          path.remove();
        } else {
          path.node.specifiers = keptSpecifiers;
        }
      }
    },

    ExportAllDeclaration(path: $FlowFixMe) {
      const sourceName: string = path.node.source.value;
      if (eliminatedReexportSources[sourceName] === true) {
        path.remove();
        return;
      }
      if (path.node.exported != null) {
        const exportedName: string =
          path.node.exported.type === 'StringLiteral'
            ? path.node.exported.value
            : path.node.exported.name;
        if (!usedNames.has(exportedName)) {
          path.replaceWith(types.importDeclaration([], path.node.source));
        }
      } else {
        if (usedExports.type === 'named' && reexportDemandBySource != null) {
          const demanded = reexportDemandBySource[sourceName] ?? [];
          if (demanded.length === 0) {
            path.replaceWith(types.importDeclaration([], path.node.source));
            return;
          }

          const safeToNarrow = demanded.filter(
            (name: string) => !directExportNames.has(name),
          );

          if (safeToNarrow.length === 0) {
            return;
          }

          const specifiers: Array<
            | types.ExportSpecifier
            | types.ExportDefaultSpecifier
            | types.ExportNamespaceSpecifier,
          > = [];
          for (const name of safeToNarrow) {
            if (!types.isValidIdentifier(name)) {
              // Keep the entire star rather than dropping a legal export
              // name (e.g. `class`) from a partially narrowed declaration.
              return;
            }
            const id = types.identifier(name);
            specifiers.push(types.exportSpecifier(id, id));
          }
          const narrowed = types.exportNamedDeclaration(
            undefined,
            specifiers,
            path.node.source,
          );
          if (moduleSyntax.inlineRequires != null) {
            // Inlining would delay a named re-export, but not `export *`.
            path.replaceWithMultiple([
              types.importDeclaration([], types.cloneNode(path.node.source)),
              narrowed,
            ]);
          } else {
            path.replaceWith(narrowed);
          }
          return;
        }

        if (usedExports.type === 'none') {
          path.replaceWith(types.importDeclaration([], path.node.source));
        }
      }
    },
  });

  if (!hasDirectEval && unusedDeclarations.size > 0) {
    traverse(ast, {
      Program(path) {
        path.scope.crawl();
        for (const name of unusedDeclarations) {
          const binding = path.scope.getBinding(name);
          if (binding == null || !binding.constant || binding.referenced) {
            continue;
          }
          const node = binding.path.node;
          if (
            node.type === 'FunctionDeclaration' ||
            (node.type === 'VariableDeclarator' &&
              node.id.type === 'Identifier' &&
              (types.isStringLiteral(node.init) ||
                types.isNumericLiteral(node.init) ||
                types.isBooleanLiteral(node.init) ||
                types.isNullLiteral(node.init) ||
                types.isFunctionExpression(node.init) ||
                types.isArrowFunctionExpression(node.init)))
          ) {
            binding.path.remove();
          }
        }
        path.stop();
      },
    });
  }

  return ast;
}

/**
 * Points the calls that imports were lowered to at the dependency slots
 * assigned by the first pass, which has already rewritten the module's own
 * `require` calls.
 */
function assignDependencySlots(
  ast: BabelNodeFile,
  calls: ReadonlySet<string>,
  indices: Readonly<{[source: string]: number}>,
  {dependencyMapName, filename}: FinalizeOptions,
): void {
  traverse(ast, {
    Program(path) {
      // Lowering adds bindings and calls that cached scopes don't include.
      path.scope.crawl();
    },
    CallExpression(path) {
      const {callee, arguments: args} = path.node;
      const source = args[0];
      if (
        callee.type !== 'Identifier' ||
        !calls.has(callee.name) ||
        source?.type !== 'StringLiteral' ||
        path.scope.getBinding(callee.name) != null
      ) {
        return;
      }
      const index = indices[source.value];
      if (typeof index !== 'number') {
        throw new Error(
          `Missing dependency '${source.value}' while finalizing ${filename}`,
        );
      }
      path.node.arguments = [
        types.memberExpression(
          types.identifier(dependencyMapName),
          types.numericLiteral(index),
          true,
        ),
      ];
    },
  });
}

/**
 * Finalize an ESM module for inclusion in the bundle:
 *  1. Parse the ESM code
 *  2. Strip unused exports (conservative)
 *  3. Convert ESM → CJS via import-export-plugin
 *  4. Wrap in __d() factory
 *  5. Generate code
 *  6. Minify (if requested)
 */
export async function finalizeModule(
  code: string,
  moduleSyntax: ModuleSyntaxMeta,
  options: FinalizeOptions,
  plugins?: FinalizePlugins,
): Promise<FinalizedOutput> {
  const parsePlugins =
    options.parserPlugins.length > 0
      ? options.parserPlugins
      : getParserPluginsForFile(options.filename);
  // $FlowFixMe[incompatible-call] `parserPlugins` is validated upstream and may include plugin tuples accepted by Babel parser.
  let ast: BabelNodeFile = babylon.parse(code, {
    sourceType: 'module',
    // $FlowFixMe[incompatible-type] parser plugin names/options are valid at runtime but broader than current Flow libdef literals.
    plugins: [...parsePlugins, 'deferredImportEvaluation'],
  });

  const {importDefault, importAll} = generateImportNames(ast);

  // Entry points and namespace consumers can retain all exports but still
  // import a side-effect-free dependency whose bindings are never read.
  ast.program.body = ast.program.body.filter(
    node =>
      node.type !== 'ImportDeclaration' ||
      options.eliminatedReexportSources[node.source.value] !== true,
  );

  if (options.usedExports.type !== 'all') {
    ast = stripUnusedExports(
      ast,
      moduleSyntax,
      options.usedExports,
      options.eliminatedReexportSources,
      options.reexportDemandBySource,
    );
  }

  // The import/export plugin places exports at the end of a module with
  // `export *`, even with live bindings. Do the same if stripping exports
  // removed it, so that modules are still evaluated in the same order.
  const hadExportAll = moduleSyntax.exports.some(
    binding => binding.type === 'reExportAll',
  );

  const transformPlugins: Array<PluginEntry> = [
    [
      plugins?.unstable_importExportPlugin ??
        metroTransformPlugins.importExportPlugin,
      {
        importDefault,
        importAll,
        liveBindings: options.liveBindings === true && !hadExportAll,
        resolve: false,
      } as ImportExportPluginOptions,
    ],
  ];
  // Imports only become inlineable once they're lowered to calls.
  if (moduleSyntax.inlineRequires != null) {
    transformPlugins.push([
      metroTransformPlugins.inlineRequiresPlugin,
      {
        ...moduleSyntax.inlineRequires,
        inlineableCalls: [importDefault, importAll],
      } as InlineRequiresPluginOptions,
    ]);
  }
  // Production ESM was already folded before dependency collection. Folding
  // during lowering can remove helpers before Program.exit inserts their uses.

  const inputSourceMap =
    options.sourceMap != null
      ? {
          version: 3,
          sources: [options.filename],
          names: [...options.sourceMap.names],
          mappings: options.sourceMap.mappings,
        }
      : undefined;

  ast = nullthrows(
    transformFromAstSync(ast, code, {
      ast: true,
      babelrc: false,
      cloneInputAst: false,
      code: false,
      comments: true,
      configFile: false,
      plugins: transformPlugins,
      sourceMaps: true,
    }).ast,
  );

  const {esmDependencyIndices} = options;
  if (esmDependencyIndices != null) {
    assignDependencySlots(
      ast,
      new Set(['require', importDefault, importAll]),
      esmDependencyIndices,
      options,
    );
  }

  ({ast} = JsFileWrapping.wrapModule(
    ast,
    importDefault,
    importAll,
    options.dependencyMapName,
    options.globalPrefix,
  ));

  const generated = generate(
    ast,
    {
      comments: true,
      compact: options.compact,
      sourceMaps: true,
      sourceFileName: options.filename,
      inputSourceMap,
    },
    code,
  );

  if (options.minify) {
    return minifyCode(
      {
        minifierPath: options.minifierPath,
        minifierConfig: options.minifierConfig,
      },
      options.filename,
      generated.code,
      generated.map,
      [options.dependencyMapName],
    );
  }

  const {lineCount, lastLineColumn} = countLines(generated.code);
  return {
    code: generated.code,
    lineCount,
    map: vlqMapFromBabelDecodedMap(
      generated.decodedMap ?? {mappings: [], names: []},
      [lineCount, lastLineColumn],
    ),
  };
}

export const getCacheKey = (
  config: JsTransformerConfig,
  opts?: Readonly<{projectRoot: string, ...}>,
): string => {
  const {
    babelTransformerPath,
    minifierPath,
    unstable_moduleIRAnalyzers,
    ...remainingConfig
  } = config;
  const analyzerNames = Object.keys(unstable_moduleIRAnalyzers ?? {});

  const filesKey = metroGetCacheKey([
    __filename,
    require.resolve(babelTransformerPath),
    require.resolve(minifierPath),
    ...analyzerNames.map(name =>
      require.resolve(nullthrows(unstable_moduleIRAnalyzers)[name]),
    ),
    require.resolve('./utils/getMinifier'),
    require.resolve('./utils/assetTransformer'),
    require.resolve('metro/private/ModuleGraph/worker/collectDependencies'),
    require.resolve('metro/private/ModuleGraph/worker/esmClassification'),
    require.resolve('metro/private/ModuleGraph/worker/generateImportNames'),
    require.resolve('metro/private/ModuleGraph/worker/JsFileWrapping'),
    require.resolve('metro/private/lib/reservedString'),
    require.resolve('metro/private/ModuleGraph/worker/importLocationsPlugin'),
    ...metroTransformPlugins.getTransformPluginCacheKeyFiles(),
    // Transform output depends on the installed version of Metro's own
    // `@babel/runtime`, which is read from its `package.json`.
    ...(config.enableBabelRuntime === true
      ? [getMetroBabelRuntimePackageJsonPath()]
      : []),
  ]);

  // $FlowFixMe[unsupported-syntax] dynamic require
  const mod = require(babelTransformerPath);
  // `getCacheKey` may be on the default export, like `transform`.
  const babelTransformer: BabelTransformer =
    mod.__esModule === true && mod.default?.getCacheKey != null
      ? mod.default
      : mod;

  // Get cache key from babel transformer, which may include user's babel config files
  const babelTransformerCacheKey = babelTransformer.getCacheKey
    ? babelTransformer.getCacheKey({
        projectRoot: opts?.projectRoot,
        enableBabelRCLookup: config.enableBabelRCLookup,
      })
    : '';

  return [
    filesKey,
    stableHash(remainingConfig).toString('hex'),
    // Analyzer paths may be absolute; only their names and contents are keyed.
    stableHash(analyzerNames).toString('hex'),
    babelTransformerCacheKey,
  ].join('$');
};

function countLines(code: string): {
  lineCount: number,
  lastLineColumn: number,
} {
  const NEWLINE = /\r\n?|\n|\u2028|\u2029/g;
  let lineCount = 1;
  let lastLineStart = 0;

  // Count lines and keep track of where the last line starts
  for (const match of code.matchAll(NEWLINE)) {
    lineCount++;
    lastLineStart = match.index + match[0].length;
  }
  return {lineCount, lastLineColumn: code.length - lastLineStart};
}

function countLinesAndTerminateMap(
  code: string,
  map: ReadonlyArray<MetroSourceMapSegmentTuple>,
): {
  lineCount: number,
  map: Array<MetroSourceMapSegmentTuple>,
} {
  const {lineCount, lastLineColumn} = countLines(code);
  const lastLineIndex1Based = lineCount;
  const lastLineNextColumn0Based = lastLineColumn;

  // If there isn't a mapping at one-past-the-last column of the last line,
  // add one that maps to nothing. This ensures out-of-bounds lookups hit the
  // null mapping rather than aliasing to whichever mapping happens to be last.
  // ASSUMPTION: Mappings are generated in order of increasing line and column.
  const lastMapping = map[map.length - 1];
  const terminatingMapping: MetroSourceMapSegmentTuple = [
    lastLineIndex1Based,
    lastLineNextColumn0Based,
  ];
  if (
    !lastMapping ||
    lastMapping[0] !== terminatingMapping[0] ||
    lastMapping[1] !== terminatingMapping[1]
  ) {
    return {
      lineCount,
      map: map.concat([terminatingMapping]),
    };
  }
  return {lineCount, map: [...map]};
}
