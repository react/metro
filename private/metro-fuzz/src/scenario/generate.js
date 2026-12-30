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

import type Choices from '../Choices';
import type {ProjectConfig} from './config';
import type {
  BundleTarget,
  CliProbe,
  Content,
  Entry,
  Scenario,
  Step,
  SubjectOptions,
} from './types';

import {
  FIXED_ACROSS_EDITS,
  HASTE_IMPL,
  POLYFILL,
  allowsRequireContext,
  generateProjectConfig,
  renderMetroConfig,
  usesReactNativeTransformer,
} from './config';
import {
  generateAsset,
  generateHostile,
  generateJson,
  generateLogText,
  generateModule,
  generatePackageJson,
  token,
} from './content';
import path from 'node:path';

/**
 * Paths are drawn from small pools, so that files shadow, replace and collide
 * with each other: a platform-specific file next to a generic one, a file
 * where a directory used to be, an import of a file that only appears later.
 */
const DIRECTORIES: ReadonlyArray<[number, string]> = [
  [8, 'project'],
  [10, 'project/src'],
  [6, 'project/src/a'],
  [3, 'project/src/a/b'],
  [4, 'project/src/b'],
  [2, 'project/src/haste'],
  [4, 'project/lib'],
  [4, 'shared/pkg-w'],
  [2, 'shared/pkg-w/lib'],
  [4, 'project/node_modules/pkg-a'],
  [2, 'project/node_modules/pkg-a/lib'],
  [2, 'project/node_modules/@scope/pkg-b'],
  [1, 'project/node_modules/pkg-a/node_modules/pkg-c'],
  [1, 'project/src/__tests__'],
  [1, 'project/src/node_modules/pkg-a'],
  [1, 'outside'],
];

const NAMES: ReadonlyArray<[number, string]> = [
  [8, 'index'],
  [8, 'a'],
  [6, 'b'],
  [4, 'c'],
  [3, 'Button'],
  [2, 'util'],
  // Names that are awkward on disk, in URLs or in specifiers.
  [1, 'with space'],
  [1, 'caf\u00e9'],
  [1, 'cafe\u0301'],
  [1, 'A'],
  [1, 'hash#name'],
  [1, 'per%41cent'],
  [1, '.hidden'],
  [1, 'x@2x'],
  [1, 'n'.repeat(200)],
];

const MODULE_SUFFIXES: ReadonlyArray<[number, string]> = [
  [30, '.js'],
  [4, '.ios.js'],
  [3, '.android.js'],
  [3, '.native.js'],
  [2, '.web.js'],
  [2, '.ts'],
  [1, '.tsx'],
  [1, '.jsx'],
  [1, '.cjs'],
  [1, '.mjs'],
  [1, '.js.js'],
  [1, '.JS'],
  [1, ''],
];

const PACKAGE_ROOTS = [
  'project/node_modules/pkg-a',
  'project/node_modules/@scope/pkg-b',
  'project/node_modules/pkg-a/node_modules/pkg-c',
  'shared/pkg-w',
];

// The innermost package that contains a file.
function packageRootOf(file: string): ?string {
  let innermost = null;
  for (const root of PACKAGE_ROOTS) {
    if (
      file.startsWith(root + '/') &&
      (innermost == null || root.length > innermost.length)
    ) {
      innermost = root;
    }
  }
  return innermost;
}

const PLATFORMS: ReadonlyArray<?string> = [null, 'ios', 'android', 'web'];

// Files that configure the build, which modules don't import.
const TOOLING_FILES = new Set([
  '.watchmanconfig',
  'metro.config.js',
  'babel.config.js',
  '.babelrc.js',
  'hasteImpl.js',
  'polyfill.js',
]);

export default function generateScenario(c: Choices): Scenario {
  const config = generateProjectConfig(c);
  const project = new ProjectModel();
  const files = generateFiles(c, config, project);
  const subjects = [
    generateSubject(c),
    ...c.list(2, 0.35, () => generateSubject(c)),
  ];
  const targets = [
    generateTarget(c, project, true),
    ...c.list(2, 0.3, () => generateTarget(c, project, false)),
  ];
  const cli = c.list<CliProbe>(2, 0.25, () => ({
    command: c.chance(0.6) ? 'build' : 'get-dependencies',
    target: c.int(targets.length),
    maxWorkers: c.chance(0.5) ? c.pick([1, 2]) : null,
    resetCache: c.chance(0.3),
  }));
  const steps = generateSteps(
    c,
    config,
    project,
    subjects.length,
    targets.length,
  );
  return {config, subjects, targets, cli, files, steps};
}

function generateSubject(c: Choices): SubjectOptions {
  return {
    useWatchman: c.chance(0.5),
    maxWorkers: c.pick([1, 2, 1, 3]),
    stickyWorkers: !c.chance(0.3),
    lazySha1: !c.chance(0.3),
    autoSaveFileMap: !c.chance(0.3),
    shareTransformResults: !c.chance(0.3),
    workerThreads: c.chance(0.2),
    transformCache: !c.chance(0.2),
    terminal: c.chance(0.5),
  };
}

function generateTarget(
  c: Choices,
  project: ProjectModel,
  main: boolean,
): BundleTarget {
  const modules = project
    .sourceFiles()
    .filter(file => file.startsWith('project/') && /\.(js|ts)$/.test(file));
  const entry =
    main || modules.length === 0 || c.chance(0.4)
      ? 'project/index.js'
      : c.pick(modules);
  return {
    entry: path.posix.relative('project', entry),
    platform: c.pick(PLATFORMS),
    dev: !c.chance(0.15),
    minify: c.chance(0.1),
    lazy: c.chance(0.3),
    excludeSource: c.chance(0.1),
    sourcePaths: c.chance(0.15) ? 'url-server' : 'absolute',
  };
}

function generateFiles(
  c: Choices,
  config: ProjectConfig,
  project: ProjectModel,
): Array<Entry> {
  const entries: Array<Entry> = [];
  // Keep the starting tree materializable even on case-insensitive volumes.
  // Edit steps can still replace a file with a directory or vice versa.
  const isInitialLeaf = (filePath: string): boolean => {
    const prefix = filePath.toLowerCase() + '/';
    return !DIRECTORIES.some(([, dir]) =>
      (dir.toLowerCase() + '/').startsWith(prefix),
    );
  };
  const addFile = (filePath: string, content: Content) => {
    entries.push({kind: 'file', path: filePath, content});
    project.addFile(filePath);
  };
  const addSymlink = (linkPath: string, target: string) => {
    entries.push({kind: 'symlink', path: linkPath, target});
    project.addSymlink(linkPath);
  };

  // Decide the module paths first, so that modules can import each other.
  const modulePaths = new Set([
    'project/index.js',
    ...c.list(14, 0.85, () => randomModulePath(c)).filter(isInitialLeaf),
  ]);
  for (const modulePath of modulePaths) {
    project.addFile(modulePath);
  }

  addFile('project/package.json', generatePackageJson(c, 'app', [], false));
  if (c.chance(0.85)) {
    // Watchman may refuse to watch a directory without one.
    addFile('project/.watchmanconfig', '{}');
    addFile('shared/.watchmanconfig', '{}');
  }
  addFile('project/metro.config.js', renderMetroConfig(config));
  addFile('project/AssetRegistry.js', ASSET_REGISTRY);
  addFile('project/hasteImpl.js', HASTE_IMPL);
  addFile('project/polyfill.js', POLYFILL);
  if (!usesReactNativeTransformer(config)) {
    addFile('project/babel.config.js', generateBabelConfig(c));
  }
  for (const packageRoot of PACKAGE_ROOTS) {
    if (c.chance(0.6)) {
      const packageFiles = [...modulePaths]
        .filter(file => file.startsWith(packageRoot + '/'))
        .map(file => path.posix.relative(packageRoot, file));
      addFile(
        packageRoot + '/package.json',
        generatePackageJson(c, packageName(packageRoot), packageFiles, false),
      );
    }
  }
  if (c.chance(0.8)) {
    addSymlink(
      'project/node_modules/pkg-w',
      c.chance(0.8) ? '../../shared/pkg-w' : '$ROOT/shared/pkg-w',
    );
  }
  for (const modulePath of modulePaths) {
    addFile(modulePath, generateFileContent(c, modulePath, project, config));
  }
  c.list(4, 0.4, () => {
    const filePath = randomOtherPath(c);
    if (isInitialLeaf(filePath)) {
      addFile(filePath, generateFileContent(c, filePath, project, config));
    }
  });
  c.list(3, 0.3, () => {
    const linkPath = randomModulePath(c);
    const target = randomSymlinkTarget(c);
    if (isInitialLeaf(linkPath)) {
      addSymlink(linkPath, target);
    }
  });
  return entries;
}

function generateSteps(
  c: Choices,
  config: ProjectConfig,
  project: ProjectModel,
  subjectCount: number,
  targetCount: number,
): Array<Step> {
  const steps: Array<Step> = [];
  const killed = new Set<number>();
  // What servers started after the last configuration edit read.
  let currentConfig = config;
  if (c.chance(0.5)) {
    // As a developer's app does, once the server starts.
    steps.push({
      type: 'connect',
      subject: c.int(subjectCount),
      target: c.int(targetCount),
    });
  }
  // Each element's draws must happen inside `list`, so that its span covers
  // them and the shrinker can delete the step whole.
  c.list(60, 0.92, () => {
    const step = c.weighted<() => ?Step | ReadonlyArray<Step>>([
      [30, () => editModule(c, project, currentConfig)],
      [10, () => writeNewFile(c, project, currentConfig)],
      [5, () => removeSomething(c, project)],
      [5, () => renameSomething(c, project)],
      [
        3,
        (): Step => ({
          type: 'symlink',
          path: randomModulePath(c),
          target: randomSymlinkTarget(c),
        }),
      ],
      [3, () => touchSomething(c, project)],
      [1, () => chmodSomething(c, project)],
      [
        1,
        (): Step => ({
          type: 'mkdir',
          path: c.pick(DIRECTORIES)[1] + '/' + pickName(c),
        }),
      ],
      [4, () => editPackageJson(c, project)],
      [
        1,
        () => {
          const edit = editConfigFile(c, currentConfig, subjectCount, killed);
          currentConfig = edit.config;
          return edit.steps;
        },
      ],
      [
        6,
        (): Step => ({type: 'sleep', ms: c.pick([0, 10, 50, 100, 300, 1000])}),
      ],
      [
        6,
        (): Step => ({
          type: 'request',
          subject: c.int(subjectCount),
          target: c.int(targetCount),
          kind: c.weighted([
            [6, 'bundle'],
            [2, 'map'],
            [1, 'assets'],
          ]),
          abortAfterMs: c.chance(0.2) ? c.pick([0, 5, 50, 200]) : null,
        }),
      ],
      [6, (): Step => ({type: 'settle'})],
      [
        4,
        (): Step => ({
          type: 'connect',
          subject: c.int(subjectCount),
          target: c.int(targetCount),
        }),
      ],
      [1, (): Step => ({type: 'disconnect', subject: c.int(subjectCount)})],
      [
        2,
        (): Step => ({
          type: 'hot-message',
          subject: c.int(subjectCount),
          message: generateHotMessage(c, project),
        }),
      ],
      [
        3,
        (): Step => ({
          type: 'log',
          subject: c.int(subjectCount),
          level: c.pick(['log', 'info', 'warn', 'error', 'debug']),
          data: [
            generateLogText(c),
            ...c.list(2, 0.3, () => generateLogText(c)),
          ],
        }),
      ],
      [
        2,
        (): Step => {
          const subject = c.int(subjectCount);
          if (killed.has(subject)) {
            killed.delete(subject);
            return {type: 'restart', subject};
          }
          killed.add(subject);
          return {
            type: 'kill',
            subject,
            signal: c.chance(0.8) ? 'SIGKILL' : 'SIGTERM',
          };
        },
      ],
    ])();
    if (Array.isArray(step)) {
      steps.push(...step);
    } else if (step != null) {
      steps.push(step);
    }
  });
  for (const subject of killed) {
    steps.push({type: 'restart', subject});
  }
  steps.push({type: 'settle'});
  if (c.chance(0.7)) {
    // Otherwise the servers are stopped with their apps still connected.
    for (let subject = 0; subject < subjectCount; subject++) {
      steps.push({type: 'disconnect', subject});
    }
  }
  return steps;
}

function editModule(
  c: Choices,
  project: ProjectModel,
  config: ProjectConfig,
): ?Step {
  const modules = project
    .sourceFiles()
    .filter(file => /\.(js|ts|tsx|jsx|cjs|mjs)$/i.test(file));
  if (modules.length === 0) {
    return null;
  }
  const filePath = c.pick(modules);
  return {
    type: 'write',
    path: filePath,
    content: generateFileContent(c, filePath, project, config),
    method: writeMethod(c),
  };
}

function writeNewFile(
  c: Choices,
  project: ProjectModel,
  config: ProjectConfig,
): Step {
  const filePath = c.chance(0.7) ? randomModulePath(c) : randomOtherPath(c);
  project.addFile(filePath);
  return {
    type: 'write',
    path: filePath,
    content: generateFileContent(c, filePath, project, config),
    method: writeMethod(c),
  };
}

function removeSomething(c: Choices, project: ProjectModel): ?Step {
  const removeDirectory = c.chance(0.2);
  const candidates = removeDirectory
    ? project.directories()
    : project.sourceFiles();
  if (candidates.length === 0) {
    return null;
  }
  const target = c.pick(candidates);
  project.remove(target);
  return {type: 'remove', path: target};
}

function renameSomething(c: Choices, project: ProjectModel): ?Step {
  const renameDirectory = c.chance(0.2);
  const candidates = renameDirectory
    ? project.directories()
    : project.sourceFiles();
  if (candidates.length === 0) {
    return null;
  }
  const from = c.pick(candidates);
  const to = renameDirectory
    ? c.pick(DIRECTORIES)[1] + '/' + pickName(c)
    : c.chance(0.3) && project.sourceFiles().length > 0
      ? c.pick(project.sourceFiles())
      : randomModulePath(c);
  project.rename(from, to);
  return {type: 'rename', from, to};
}

function touchSomething(c: Choices, project: ProjectModel): ?Step {
  const files = project.sourceFiles();
  return files.length === 0 ? null : {type: 'touch', path: c.pick(files)};
}

function chmodSomething(c: Choices, project: ProjectModel): ?Step {
  const files = project.sourceFiles();
  return files.length === 0
    ? null
    : {type: 'chmod', path: c.pick(files), readable: c.chance(0.5)};
}

function editPackageJson(c: Choices, project: ProjectModel): Step {
  const packageRoot = c.pick(['project', ...PACKAGE_ROOTS]);
  const packageFiles = project
    .files()
    .filter(file => file.startsWith(packageRoot + '/'))
    .map(file => path.posix.relative(packageRoot, file));
  project.addFile(packageRoot + '/package.json');
  return {
    type: 'write',
    path: packageRoot + '/package.json',
    content: generatePackageJson(
      c,
      packageRoot === 'project' ? 'app' : packageName(packageRoot),
      packageFiles,
      true,
    ),
    method: writeMethod(c),
  };
}

/**
 * A message to `/hot`: the kinds clients send, well-formed or not, with entry
 * points that exist or don't.
 */
function generateHotMessage(c: Choices, project: ProjectModel): string {
  const projectFiles = project
    .sourceFiles()
    .filter(file => file.startsWith('project/'));
  const entryUrl = () =>
    c.pick<() => string>([
      () =>
        `http://localhost:8081/${(projectFiles.length > 0
          ? c.pick(projectFiles)
          : 'project/index.js'
        )
          .replace(/^project\//, '')
          .replace(
            /\.[^./]*$/,
            '',
          )}.bundle?platform=${c.pick(['ios', 'android', 'web'])}&dev=true`,
      () => 'http://localhost:8081/missing.bundle?platform=ios&dev=true',
      () =>
        'http://localhost:8081/index.bundle?platform=ios&dev=true&lazy=true',
      () => 'not a url',
      () => '',
      () => 'http://localhost:8081/%E0%A4%A.bundle',
      () => 'http://localhost:8081/index.map?platform=ios',
    ])();
  return c.pick<() => string>([
    () =>
      JSON.stringify({type: 'register-entrypoints', entryPoints: [entryUrl()]}),
    () =>
      JSON.stringify({
        type: 'register-entrypoints',
        entryPoints: [entryUrl(), entryUrl()],
      }),
    () => JSON.stringify({type: 'register-entrypoints'}),
    () =>
      JSON.stringify({
        type: 'register-entrypoints',
        entryPoints: 'index.bundle',
      }),
    () => JSON.stringify({type: 'heartbeat'}),
    () => JSON.stringify({type: 'log-opt-in'}),
    () => JSON.stringify({type: 'log', level: 'log', data: 'not an array'}),
    () => JSON.stringify({type: 'log', level: 'constructor', data: ['x']}),
    () =>
      JSON.stringify({type: 'log', level: 'groupCollapsed', data: ['group']}),
    () => JSON.stringify({type: 'unknown-type'}),
    () => JSON.stringify({type: null}),
    () => 'not json',
    () => '',
    () => '[]',
    () => 'null',
  ])();
}

/**
 * Metro reads its own and Babel's configuration when it starts, so a changed
 * configuration file is followed by restarting every server, as a user would.
 */
function editConfigFile(
  c: Choices,
  config: ProjectConfig,
  subjectCount: number,
  killed: Set<number>,
): {config: ProjectConfig, steps: ReadonlyArray<Step>} {
  let nextConfig = config;
  const files = c.pick<() => Array<[string, string]>>([
    () => {
      const edited: {[optionPath: string]: string} = {
        ...generateProjectConfig(c),
      };
      for (const optionPath of FIXED_ACROSS_EDITS) {
        delete edited[optionPath];
        if (config[optionPath] != null) {
          edited[optionPath] = config[optionPath];
        }
      }
      nextConfig = edited;
      return [
        ['project/metro.config.js', renderMetroConfig(edited)],
        // Metro's own transformer needs a Babel configuration, as when the
        // project was generated.
        ...(usesReactNativeTransformer(edited)
          ? []
          : [['project/babel.config.js', generateBabelConfig(c)]]),
      ];
    },
    () => [['project/babel.config.js', generateBabelConfig(c)]],
    () => [
      [
        c.pick(['project/src', 'project/src/a', 'project/lib']) +
          '/.babelrc.js',
        generateBabelrc(c),
      ],
    ],
  ])();
  const steps: Array<Step> = files.map(([filePath, content]) => ({
    type: 'write',
    path: filePath,
    content,
    method: 'rename',
  }));
  for (let subject = 0; subject < subjectCount; subject++) {
    if (!killed.has(subject)) {
      steps.push({type: 'kill', subject, signal: 'SIGTERM'});
    }
    steps.push({type: 'restart', subject});
  }
  killed.clear();
  return {config: nextConfig, steps};
}

function generateFileContent(
  c: Choices,
  filePath: string,
  project: ProjectModel,
  config: ProjectConfig,
): Content {
  if (/\.json$/.test(filePath)) {
    return generateJson(c);
  }
  if (/\.(png|gif)$/.test(filePath)) {
    return generateAsset(c);
  }
  if (/\.txt$/.test(filePath)) {
    return token(c);
  }
  const specifiers = specifiersFrom(filePath, project);
  const context = {
    likelySpecifiers: specifiers.likely,
    otherSpecifiers: specifiers.other,
    contextDirectories: ['.', './a', '../lib', '..', './missing'],
    allowRequireContext: allowsRequireContext(config),
  };
  return c.chance(0.12)
    ? generateHostile(c, context)
    : generateModule(c, context);
}

function writeMethod(c: Choices): 'rename' | 'in-place' | 'two-halves' {
  return c.weighted([
    [5, 'in-place'],
    [3, 'rename'],
    [1, 'two-halves'],
  ]);
}

function randomModulePath(c: Choices): string {
  return `${c.weighted(DIRECTORIES)}/${pickName(c)}${c.weighted(MODULE_SUFFIXES)}`;
}

function randomOtherPath(c: Choices): string {
  return `${c.weighted(DIRECTORIES)}/${pickName(c)}${c.pick([
    '.json',
    '.png',
    '@2x.png',
    '@3x.png',
    '.ios.png',
    '.txt',
    '.gif',
  ])}`;
}

function pickName(c: Choices): string {
  return c.weighted(NAMES);
}

function randomSymlinkTarget(c: Choices): string {
  return c.pick([
    './a.js',
    './index.js',
    '../lib/index.js',
    '../lib',
    './a',
    '..',
    '.',
    '../../outside/a.js',
    '$ROOT/project/src/a.js',
    '$ROOT/shared/pkg-w',
    './missing.js',
    './self-loop.js',
  ]);
}

function packageName(packageRoot: string): string {
  return (packageRoot.split('/node_modules/').pop() ?? '').replace(
    /^shared\//,
    '',
  );
}

/**
 * Specifiers a module at `filePath` might use for the files in the model:
 * relative paths with and without extensions, directory imports, Haste names
 * and package names with and without subpaths.
 */
function specifiersFrom(
  filePath: string,
  project: ProjectModel,
): {likely: Array<string>, other: Array<string>} {
  const from = path.posix.dirname(filePath);
  const likely = new Set<string>();
  const other = new Set<string>([
    'pkg-w',
    'pkg-a/sub',
    'app',
    './AssetRegistry',
  ]);
  for (const file of project.files()) {
    if (file === filePath || TOOLING_FILES.has(path.posix.basename(file))) {
      continue;
    }
    let relative = path.posix.relative(from, file);
    if (relative !== '..' && !relative.startsWith('../')) {
      relative = './' + relative;
    }
    likely.add(relative);
    if (
      /[^.]\.js$/.test(relative) &&
      !/\.(ios|android|native|web)\.js$/.test(relative)
    ) {
      likely.add(relative.slice(0, -3));
    }
    other.add(
      relative.replace(/(\.(ios|android|native|web))?\.(js|ts|tsx|jsx)$/, ''),
    );
    if (/\/index\.js$/.test(relative)) {
      other.add(path.posix.dirname(relative));
    }
    if (file.includes('/haste/')) {
      other.add(path.posix.basename(file).replace(/\..*$/, ''));
    }
    const packageRoot = packageRootOf(file);
    if (packageRoot != null) {
      const name = packageName(packageRoot);
      other.add(name);
      other.add(
        name +
          '/' +
          path.posix.relative(packageRoot, file).replace(/\.js$/, ''),
      );
    }
  }
  return {
    likely: [...likely].sort(),
    other: [...other].filter(specifier => !likely.has(specifier)).sort(),
  };
}

/**
 * An approximate model of the tree the steps produce, to pick plausible
 * targets for later steps. It needn't be exact: the checks compare Metro with
 * a fresh build of whatever is really on disk.
 */
class ProjectModel {
  #files: Set<string> = new Set();
  #symlinks: Set<string> = new Set();

  addFile(filePath: string): void {
    this.#files.add(filePath);
  }

  addSymlink(linkPath: string): void {
    this.#symlinks.add(linkPath);
  }

  files(): Array<string> {
    return [...this.#files].sort();
  }

  /** Files that steps may edit, move or remove: all but the build's own. */
  sourceFiles(): Array<string> {
    return this.files().filter(
      file => !TOOLING_FILES.has(path.posix.basename(file)),
    );
  }

  directories(): Array<string> {
    const directories = new Set<string>();
    for (const file of this.#files) {
      let dir = path.posix.dirname(file);
      while (dir !== '.' && dir.includes('/')) {
        directories.add(dir);
        dir = path.posix.dirname(dir);
      }
    }
    return [...directories].sort();
  }

  remove(target: string): void {
    for (const file of this.#files) {
      if (file === target || file.startsWith(target + '/')) {
        this.#files.delete(file);
      }
    }
    this.#symlinks.delete(target);
  }

  rename(from: string, to: string): void {
    for (const file of [...this.#files]) {
      if (file === from || file.startsWith(from + '/')) {
        this.#files.delete(file);
        this.#files.add(to + file.slice(from.length));
      }
    }
  }
}

const ASSET_REGISTRY = `module.exports = {
  registerAsset(asset) {
    return asset;
  },
};
`;

/**
 * Babel configuration for Metro's default Babel transformer. Plugins are
 * resolved from the fuzzer's own dependencies, so the project needn't install
 * them.
 */
function generateBabelConfig(c: Choices): string {
  const lazy = c.chance(0.2);
  const strictMode = c.chance(0.1);
  return `const path = require('node:path');

module.exports = api => {
  api.cache.using(() => process.env.BABEL_ENV);
  const resolve = name => require.resolve(name, {paths: [process.env.METRO_FUZZ_PLUGIN_ROOT]});
  return {
    plugins: [
      [resolve('@babel/plugin-transform-modules-commonjs'), {lazy: ${String(lazy)}, strictMode: ${String(!strictMode)}}],
      ...(api.env('development') ? [resolve('react-refresh/babel')] : []),
    ],
    overrides: [
      {
        // Metro's runtime, when Metro runs from source, is written in Flow.
        test: filename => filename != null && filename.includes(path.sep + 'metro-runtime' + path.sep),
        plugins: [
          resolve('flow-parser/babel-plugin'),
          resolve('babel-plugin-transform-flow-enums'),
          resolve('@babel/plugin-transform-flow-strip-types'),
        ],
      },
    ],
  };
};
`;
}

function generateBabelrc(c: Choices): string {
  return `module.exports = {
  plugins: [
    [require.resolve('@babel/plugin-transform-modules-commonjs', {paths: [process.env.METRO_FUZZ_PLUGIN_ROOT]}), {lazy: ${String(c.chance(0.5))}}],
  ],
};
`;
}
