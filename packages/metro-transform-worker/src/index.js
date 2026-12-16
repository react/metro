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
import * as babelCore from '@babel/core';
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
import {mayInlineNode} from 'metro-transform-plugins/private/inline-plugin';
import {inlineFileRequires} from 'metro-transform-plugins/private/inline-requires-plugin';
import needsBlockHoisting from 'metro-transform-plugins/private/utils/needsBlockHoisting';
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
  unstable_memoizeInlineRequires?: boolean,
  unstable_nonMemoizedInlineRequires?: ReadonlyArray<string>,
  unstable_staticHermesOptimizedRequire?: boolean,
  unstable_transformProfile: TransformProfile,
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

type TransformResponse = Readonly<{
  dependencies: ReadonlyArray<TransformResultDependency>,
  output: ReadonlyArray<JsOutput>,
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
  config: JsTransformerConfig,
  filename: string,
  code: string,
  map: ?BasicSourceMap,
  reserved?: ReadonlyArray<string> = [],
): Promise<{
  code: string,
  lineCount: number,
  map: VlqMap,
  ...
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

// Babel caches each plugin's instance by the identity of the plugins array
// and of the plugin's options, so passes over different files reuse the same
// arrays wherever their options are equal.
const inlinePassPluginsCache: Map<string, Plugins> = new Map();
// A worker sees a handful of option combinations, so this bounds the cache
// only against a caller that varies options per file.
const MAX_INLINE_PASS_PLUGINS_CACHE_SIZE = 100;
let constantFoldingPassPlugins: ?Plugins = null;

function getMemoizeCalls(options: JsTransformOptions): unknown {
  return (
    options.customTransformOptions?.unstable_memoizeInlineRequires ??
    options.unstable_memoizeInlineRequires
  );
}

function getInlineRequiresOptions(
  options: JsTransformOptions,
  importDefault: string,
  importAll: string,
): InlineRequiresPluginOptions {
  return {
    ignoredRequires: options.nonInlinedRequires,
    inlineableCalls: [importDefault, importAll],
    // $FlowFixMe[incompatible-type] is this always (?boolean)?
    memoizeCalls: getMemoizeCalls(options),
    nonMemoizedModules: options.unstable_nonMemoizedInlineRequires,
  };
}

function getInlinePassPlugins(
  options: JsTransformOptions,
  importDefault: string,
  importAll: string,
): Plugins {
  const key = JSON.stringify([
    options.experimentalImportSupport === true,
    options.inlineRequires,
    options.nonInlinedRequires,
    getMemoizeCalls(options),
    options.unstable_nonMemoizedInlineRequires,
    options.dev,
    options.inlinePlatform,
    options.platform,
    importDefault,
    importAll,
  ]);
  const cached = inlinePassPluginsCache.get(key);
  if (cached != null) {
    return cached;
  }

  // Perform the import-export transform (in case it's still needed), then
  // fold requires and perform constant folding (if in dev).
  const plugins: Array<PluginEntry> = [];

  if (options.experimentalImportSupport === true) {
    plugins.push([
      metroTransformPlugins.importExportPlugin,
      {
        importAll,
        importDefault,
        resolve: false,
      } as ImportExportPluginOptions,
    ]);
  }

  if (options.inlineRequires) {
    plugins.push([
      metroTransformPlugins.inlineRequiresPlugin,
      getInlineRequiresOptions(options, importDefault, importAll),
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

  if (inlinePassPluginsCache.size >= MAX_INLINE_PASS_PLUGINS_CACHE_SIZE) {
    inlinePassPluginsCache.clear();
  }
  inlinePassPluginsCache.set(key, plugins);
  return plugins;
}

function getConstantFoldingPassPlugins(): Plugins {
  constantFoldingPassPlugins ??= [metroTransformPlugins.constantFoldingPlugin];
  return constantFoldingPassPlugins;
}

const SOURCE_MAPPING_URL = 'sourceMappingURL';
const BLOCK_TYPES: ReadonlySet<string> = new Set(
  babelCore.types.FLIPPED_ALIAS_KEYS.Block,
);

type InlinePassInput = {
  // A comment that Babel's normalizeFile could take as a sourceMappingURL.
  hasSourceMappingURLComment: boolean,
  // A node the inline plugin could replace, or a block or switch case whose
  // statements Babel's internal blockHoist plugin would reorder.
  mayChange: boolean,
};

function commentsMention(comments: unknown, text: string): boolean {
  if (!Array.isArray(comments)) {
    return comments != null;
  }
  for (let i = 0; i < comments.length; i++) {
    // $FlowFixMe[incompatible-use] Comments have a `value`.
    const value = comments[i]?.value;
    if (typeof value !== 'string' || value.includes(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Finds what decides how the inline pass can run. This walks the nodes that
 * Babel's normalizeFile and the pass's traversal visit, through the
 * `@babel/types` of the `@babel/core` that runs them.
 */
function scanInlinePassInput(
  ast: BabelNodeFile,
  inlineOptions: Readonly<{dev: boolean, inlinePlatform: boolean, ...}>,
  initialMayChange: boolean,
): InlinePassInput {
  const result: InlinePassInput = {
    hasSourceMappingURLComment: false,
    mayChange: initialMayChange,
  };
  babelCore.types.traverseFast(ast, node => {
    if (
      !result.hasSourceMappingURLComment &&
      (commentsMention(node.leadingComments, SOURCE_MAPPING_URL) ||
        commentsMention(node.innerComments, SOURCE_MAPPING_URL) ||
        commentsMention(node.trailingComments, SOURCE_MAPPING_URL))
    ) {
      result.hasSourceMappingURLComment = true;
    }
    if (
      !result.mayChange &&
      (mayInlineNode(node, inlineOptions) ||
        needsBlockHoisting(node, BLOCK_TYPES))
    ) {
      result.mayChange = true;
    }
  });
  return result;
}

function runPass(
  ast: BabelNodeFile,
  plugins: Plugins,
  {
    cloneInputAst,
    filename,
    hasSourceMappingURLComment,
  }: Readonly<{
    cloneInputAst: boolean,
    filename: string,
    hasSourceMappingURLComment: boolean,
  }>,
): BabelNodeFile {
  return nullthrows(
    transformFromAstSync(ast, '', {
      ast: true,
      babelrc: false,
      browserslistConfigFile: false,
      cloneInputAst,
      code: false,
      comments: true,
      configFile: false,
      filename,
      // Babel removes sourceMappingURL comments from its input unless this
      // is false, at the cost of two walks over the whole AST.
      inputSourceMap: hasSourceMappingURLComment ? undefined : false,
      plugins,
      sourceMaps: false,
    }).ast,
  );
}

async function transformJS(
  file: JSFile,
  {config, options, projectRoot}: TransformationContext,
): Promise<TransformResponse> {
  // Transformers can output null ASTs (if they ignore the file). In that case
  // we need to parse the module source code to get their AST.
  let ast = file.ast ?? babylon.parse(file.code, {sourceType: 'unambiguous'});

  const {importDefault, importAll} = generateImportNames(ast);

  // Add "use strict" if the file was parsed as a module, and the directive did
  // not exist yet.
  const {directives} = ast.program;

  if (
    ast.program.sourceType === 'module' &&
    directives != null &&
    directives.findIndex(d => d.value.value === 'use strict') === -1
  ) {
    directives.push(types.directive(types.directiveLiteral('use strict')));
  }

  const disableInputAstCloning =
    config.unstable_disableInputAstCloning === true;
  const input = scanInlinePassInput(
    ast,
    options,
    options.experimentalImportSupport === true,
  );

  // Whether Babel's cached scope for the AST may be out of date after the
  // inline pass.
  let scopeMayBeStale = true;
  if (
    disableInputAstCloning &&
    !input.mayChange &&
    !input.hasSourceMappingURLComment &&
    // Memoized requires are declared at the top of the program, which
    // blockHoist then moves below any statements that earlier transforms
    // marked to hoist (e.g. Babel's interop helpers).
    !getMemoizeCalls(options)
  ) {
    // Nothing in the inline pass but inline-requires can change this AST, and
    // inline-requires acts only on exiting the program, so run just that, on
    // the program path and scope that a Babel pass over this uncloned AST
    // would take from Babel's cache.
    scopeMayBeStale =
      options.inlineRequires === true &&
      inlineFileRequires(
        babelCore,
        ast,
        getInlineRequiresOptions(options, importDefault, importAll),
      );
  } else {
    // Not-Cloning the input AST here should be safe because other code paths above this call
    // are mutating the AST as well and no code is depending on the original AST.
    // However, switching the flag to false caused issues with ES Modules if `experimentalImportSupport` isn't used https://github.com/react/metro/issues/641
    // either because one of the plugins is doing something funky or Babel messes up some caches.
    // Make sure to test the above mentioned case before flipping the flag back to false.
    ast = runPass(
      ast,
      getInlinePassPlugins(options, importDefault, importAll),
      {
        cloneInputAst: !disableInputAstCloning,
        filename: file.filename,
        hasSourceMappingURLComment: input.hasSourceMappingURLComment,
      },
    );
  }

  if (!options.dev) {
    // Run the constant folding plugin in its own pass, avoiding race conditions
    // with other plugins that have exit() visitors on Program (e.g. the ESM
    // transform).
    if (disableInputAstCloning && scopeMayBeStale) {
      // Babel reuses scopes cached by earlier passes over the same uncloned
      // AST, so constant folding would strip functions those passes started
      // using (https://github.com/react/metro/issues/641).
      traverse.cache.clearScope();
    }
    ast = runPass(ast, getConstantFoldingPassPlugins(), {
      cloneInputAst: false,
      filename: file.filename,
      hasSourceMappingURLComment: input.hasSourceMappingURLComment,
    });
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

  // $FlowFixMe[unsupported-syntax]
  const babelTransformer = require(babelTransformerPath) as BabelTransformer;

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
  const terminatingMapping = [lastLineIndex1Based, lastLineNextColumn0Based];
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
