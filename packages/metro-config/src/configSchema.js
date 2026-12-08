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

import type {Infer, Schema} from './schema';
import type {
  ConfigT,
  InputConfigT,
  PerfLoggerFactory,
  ServerMiddleware,
} from './types';
import type {CustomResolver} from 'metro';
import type {MetroCache} from 'metro-cache';
import type {
  CacheManagerFactory,
  InputFileMapPlugin,
} from 'metro/private/node-haste/DependencyGraph/createFileMap';

import * as s from './schema';
import {types} from 'node:util';

type Serializer = ConfigT['serializer'];
type Server = ConfigT['server'];
type Symbolicator = ConfigT['symbolicator'];
type Transformer = ConfigT['transformer'];

function fn<F>(): Schema<F> {
  return s.custom('function', input => typeof input === 'function');
}

function hasMethods(input: unknown, names: ReadonlyArray<string>): boolean {
  return (
    s.isPlainObject(input) &&
    names.every(name => typeof input[name] === 'function')
  );
}

const regExp: Schema<RegExp> = s.custom('RegExp', types.isRegExp);
const buffer: Schema<Buffer> = s.custom('Buffer', Buffer.isBuffer);
const stringArray = s.array(s.string());

const resolverSchema = s.partialObject({
  assetExts: stringArray,
  assetResolutions: stringArray,
  blockList: s.union([regExp, s.array(regExp)]),
  disableHierarchicalLookup: s.boolean(),
  dependencyExtractor: s.nullish(s.string()),
  emptyModulePath: s.string(),
  enableGlobalPackages: s.boolean(),
  extraNodeModules: s.record(s.string()),
  hasteImplModulePath: s.nullish(s.string()),
  nodeModulesPaths: stringArray,
  platforms: stringArray,
  resolveRequest: s.nullish(fn<CustomResolver>()),
  resolverMainFields: stringArray,
  schemeResolvers: s.record(fn<CustomResolver>()),
  sourceExts: stringArray,
  unstable_allowVirtualModules: s.boolean(),
  unstable_applyBrowserSpecAfterExports: s.boolean(),
  unstable_conditionNames: stringArray,
  unstable_conditionsByPlatform: s.record(stringArray),
  unstable_enablePackageExports: s.boolean(),
  unstable_incrementalResolution: s.boolean(),
  unstable_resolveExportsFromPackageRoot: s.boolean(),
  useWatchman: s.nullish(s.boolean()),
  requireCycleIgnorePatterns: s.array(regExp),
  unstable_forceFullRefreshPatterns: s.array(regExp),
});

const serializerSchema = s.partialObject({
  createModuleIdFactory: fn<Serializer['createModuleIdFactory']>(),
  customSerializer:
    s.nullish(fn<NonNullable<Serializer['customSerializer']>>()),
  experimentalSerializerHook: fn<Serializer['experimentalSerializerHook']>(),
  getModulesRunBeforeMainModule:
    fn<Serializer['getModulesRunBeforeMainModule']>(),
  getPolyfills: fn<Serializer['getPolyfills']>(),
  getRunModuleStatement: fn<Serializer['getRunModuleStatement']>(),
  polyfillModuleNames: stringArray,
  processModuleFilter: fn<Serializer['processModuleFilter']>(),
  isThirdPartyModule: fn<Serializer['isThirdPartyModule']>(),
  unstable_inlineDependencyMap: s.boolean(),
  unstable_lazilyDefineModules: s.boolean(),
});

const serverMiddleware = s.custom<ServerMiddleware>(
  'function | [string, function]',
  input =>
    typeof input === 'function' ||
    (Array.isArray(input) &&
      input.length === 2 &&
      typeof input[0] === 'string' &&
      typeof input[1] === 'function'),
);

const serverSchema = s.partialObject({
  enhanceMiddleware: fn<Server['enhanceMiddleware']>(),
  forwardClientLogs: s.boolean(),
  port: s.number(),
  rewriteRequestUrl: fn<Server['rewriteRequestUrl']>(),
  unstable_middleware: s.array(serverMiddleware),
  unstable_onServerCreated: fn<Server['unstable_onServerCreated']>(),
  unstable_priorityMiddleware: s.array(serverMiddleware),
  unstable_serverRoot: s.nullish(s.string()),
  useGlobalHotkey: s.boolean(),
  verifyConnections: s.boolean(),
  tls: s.union([
    s.literal(false),
    s.partialObject({
      ca: s.union([s.string(), buffer]),
      cert: s.union([s.string(), buffer]),
      key: s.union([s.string(), buffer]),
      requestCert: s.boolean(),
    }),
  ]),
});

const symbolicatorSchema = s.partialObject({
  customizeFrame: fn<Symbolicator['customizeFrame']>(),
  customizeStack: fn<Symbolicator['customizeStack']>(),
});

// Unknown keys are allowed: custom transformers read their own options from
// the transformer config.
const transformerSchema = s.partialObject(
  {
    allowOptionalDependencies: s.custom<
      Transformer['allowOptionalDependencies'],
    >(
      'boolean | {exclude: Array<string>}',
      input =>
        typeof input === 'boolean' ||
        (s.isPlainObject(input) &&
          Array.isArray(input.exclude) &&
          input.exclude.every(item => typeof item === 'string')),
    ),
    assetPlugins: stringArray,
    assetRegistryPath: s.string(),
    asyncRequireModulePath: s.string(),
    babelTransformerPath: s.string(),
    dynamicDepsInPackages: s.union([
      s.literal('throwAtRuntime'),
      s.literal('reject'),
    ]),
    enableBabelRCLookup: s.boolean(),
    enableBabelRuntime: s.union([s.boolean(), s.string()]),
    getTransformOptions: fn<Transformer['getTransformOptions']>(),
    globalPrefix: s.string(),
    hermesParser: s.boolean(),
    minifierConfig: s.custom<Transformer['minifierConfig']>(
      'object',
      s.isPlainObject,
    ),
    minifierPath: s.string(),
    optimizationSizeLimit: s.number(),
    publicPath: s.string(),
    // Values are partial `ExtraTransformOptions`, which aren't checked.
    transformVariants: s.record(
      s.custom<Transformer['transformVariants'][string]>(
        'object',
        s.isPlainObject,
      ),
    ),
    unstable_allowRequireContext: s.boolean(),
    unstable_compactOutput: s.boolean(),
    unstable_dependencyMapReservedName: s.nullish(s.string()),
    unstable_disableInputAstCloning: s.boolean(),
    unstable_disableModuleWrapping: s.boolean(),
    unstable_disableNormalizePseudoGlobals: s.boolean(),
    unstable_memoizeInlineRequires: s.boolean(),
    unstable_nonMemoizedInlineRequires: stringArray,
    unstable_shareTransformResults: s.boolean(),
    unstable_supportsInlineModules: s.boolean(),
    unstable_workerThreads: s.boolean(),
  },
  {unknownKeys: 'ignore'},
);

const watcherSchema = s.partialObject({
  additionalExts: stringArray,
  healthCheck: s.partialObject({
    enabled: s.boolean(),
    filePrefix: s.string(),
    interval: s.number(),
    timeout: s.number(),
  }),
  unstable_autoSaveCache: s.partialObject({
    debounceMs: s.number(),
    enabled: s.boolean(),
  }),
  unstable_lazySha1: s.boolean(),
  watchman: s.partialObject({
    deferStates: stringArray,
  }),
});

const inputConfigSchema = s.partialObject({
  cacheStores: s.union([
    s.array(
      s.custom<ConfigT['cacheStores'][number]>('CacheStore', input =>
        hasMethods(input, ['get', 'set']),
      ),
    ),
    fn<(metroCache: MetroCache) => ConfigT['cacheStores']>(),
  ]),
  cacheVersion: s.string(),
  fileMapCacheDirectory: s.string(),
  hasteMapCacheDirectory: s.string(),
  maxWorkers: s.number(),
  projectRoot: s.string(),
  reporter: s.custom<ConfigT['reporter']>('Reporter', input =>
    hasMethods(input, ['update']),
  ),
  resetCache: s.boolean(),
  stickyWorkers: s.boolean(),
  transformerPath: s.string(),
  unstable_fileMapCacheManagerFactory: fn<CacheManagerFactory>(),
  unstable_fileMapPlugins: s.array(
    s.custom<InputFileMapPlugin>('FileMapPlugin', s.isPlainObject),
  ),
  unstable_hedgeCacheReadsAfterMs: s.nullish(s.number()),
  unstable_perfLoggerFactory: s.nullish(fn<PerfLoggerFactory>()),
  watchFolders: stringArray,

  resolver: resolverSchema,
  serializer: serializerSchema,
  server: serverSchema,
  symbolicator: symbolicatorSchema,
  transformer: transformerSchema,
  watcher: watcherSchema,
});

/**
 * The schema for `InputConfigT`.
 *
 * This annotation checks that every value the schema accepts is allowed by
 * `InputConfigT`, and `inputConfigSchemaAcceptsEveryConfig` checks the
 * converse, so the schema and the type stay the same type.
 */
export const configSchema: Schema<InputConfigT> = inputConfigSchema;

// Never called. Typechecks only if every `InputConfigT` is a valid input.
// eslint-disable-next-line no-unused-vars
function inputConfigSchemaAcceptsEveryConfig(
  config: InputConfigT,
): Infer<typeof inputConfigSchema> {
  return config;
}
