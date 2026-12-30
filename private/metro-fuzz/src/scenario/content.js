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
import type {Content} from './types';

/**
 * File contents: valid modules, which keep the equivalence checks comparing
 * real bundles, and a catalogue of inputs that try to knock Metro off its
 * happy path.
 *
 * Valid modules follow one shape, so that the HMR checks can compare a live
 * app with a freshly loaded one: a module exports either only components
 * (functions with capitalised names, which React Refresh treats as update
 * boundaries) or plain values with a `describe` function. Both return
 * `[token, ...dependencies]` when called, reading their dependencies only
 * then, through the `__fuzz` global the HMR client installs.
 */

export type ModuleContext = Readonly<{
  // Specifiers this module may import, e.g. './a', '../lib/b.js', 'pkg-a/sub':
  // ones that name an existing file outright, and ones that may resolve
  // depending on the platform, package configuration and files to come.
  likelySpecifiers: ReadonlyArray<string>,
  otherSpecifiers: ReadonlyArray<string>,
  // Directories that `require.context` may name, relative to the module.
  contextDirectories: ReadonlyArray<string>,
  allowRequireContext: boolean,
}>;

type Dependency =
  | {
      kind:
        | 'import-default'
        | 'import-namespace'
        | 'import-named'
        | 'export-all'
        | 'export-named'
        | 'require'
        | 'inline-require'
        | 'optional-require'
        | 'import()'
        | 'resolveWeak',
      specifier: string,
    }
  | {
      kind: 'require.context',
      directory: string,
      recursive: boolean,
      filter: string,
      mode: 'sync' | 'eager' | 'lazy' | 'lazy-once',
    };

export function token(c: Choices): string {
  return 't' + c.int(0x10000).toString(16).padStart(4, '0');
}

export function generateModule(c: Choices, context: ModuleContext): string {
  const esm = c.chance(0.6);
  const component = c.chance(0.5);
  const id = token(c);
  const dependencies = c.list(5, 0.6, () => generateDependency(c, context));

  const header = [];
  const values = [];
  dependencies.forEach((dependency, i) => {
    const name = `d${i}`;
    const specifier = JSON.stringify(dependency.specifier ?? '');
    switch (dependency.kind) {
      case 'import-default':
        header.push(`import ${name} from ${specifier};`);
        values.push(name);
        break;
      case 'import-namespace':
        header.push(`import * as ${name} from ${specifier};`);
        values.push(name);
        break;
      case 'import-named':
        header.push(`import {describe as ${name}} from ${specifier};`);
        values.push(name);
        break;
      case 'export-all':
        // Re-exports make this module a plain one, whatever its role.
        header.push(`export * from ${specifier};`);
        break;
      case 'export-named':
        header.push(`export {default as ${name}} from ${specifier};`);
        break;
      case 'require':
        header.push(`const ${name} = require(${specifier});`);
        values.push(name);
        break;
      case 'inline-require':
        values.push(`require(${specifier})`);
        break;
      case 'optional-require':
        header.push(
          `let ${name};`,
          'try {',
          `  ${name} = require(${specifier});`,
          '} catch {',
          `  ${name} = 'missing';`,
          '}',
        );
        values.push(name);
        break;
      case 'import()':
        values.push(`import(${specifier})`);
        break;
      case 'resolveWeak':
        values.push(`__fuzz.weak(require.resolveWeak(${specifier}))`);
        break;
      case 'require.context':
        values.push(
          `require.context(${JSON.stringify(dependency.directory)}, ${String(
            dependency.recursive,
          )}, /${dependency.filter}/, ${JSON.stringify(dependency.mode)})`,
        );
        break;
    }
  });

  const body = `return [${[JSON.stringify(id), ...values.map(value => `__fuzz.r(${value})`)].join(', ')}];`;
  const lines = [...header];
  if (esm) {
    lines.push(
      component
        ? `export default function Component_${id}() {\n  ${body}\n}`
        : `export const token = ${JSON.stringify(id)};\nexport function describe() {\n  ${body}\n}`,
    );
  } else {
    // A function declaration, so that React Refresh registers the component.
    lines.push(
      component
        ? `function Component_${id}() {\n  ${body}\n}\nmodule.exports = Component_${id};`
        : `module.exports = {\n  token: ${JSON.stringify(id)},\n  describe() {\n    ${body}\n  },\n};`,
    );
  }
  return decorate(c, lines.join('\n') + '\n');
}

function generateDependency(c: Choices, context: ModuleContext): Dependency {
  if (context.allowRequireContext && c.chance(0.08)) {
    return {
      kind: 'require.context',
      directory:
        context.contextDirectories.length > 0
          ? c.pick(context.contextDirectories)
          : '.',
      recursive: c.chance(0.5),
      filter: c.pick(['\\.js$', '.*', '^\\.\\/[a-c]', '\\.(js|json)$', 'x']),
      mode: c.pick(['sync', 'eager', 'lazy', 'lazy-once']),
    };
  }
  const specifier = c.weighted<() => string>([
    [
      context.likelySpecifiers.length > 0 ? 12 : 0,
      () => c.pick(context.likelySpecifiers),
    ],
    [
      context.otherSpecifiers.length > 0 ? 6 : 0,
      () => c.pick(context.otherSpecifiers),
    ],
    [
      1,
      () =>
        c.pick([
          './missing',
          'missing-package',
          '../../escape',
          '#internal',
          'fuzz:src/a',
          '@alias/a',
          'aliased-pkg',
          'metro:runtime/modules/empty-module',
          'metro:inline,' + encodeURIComponent('export const inline = 1;'),
        ]),
    ],
  ])();
  const kind = c.weighted<Exclude<Dependency['kind'], 'require.context'>>([
    [10, 'import-default'],
    [5, 'require'],
    [3, 'import-namespace'],
    [2, 'import-named'],
    [2, 'inline-require'],
    [1, 'export-all'],
    [1, 'export-named'],
    [2, 'optional-require'],
    [3, 'import()'],
    [1, 'resolveWeak'],
  ]);
  return {kind, specifier};
}

/**
 * Syntax that is valid but unusual, appended to otherwise valid modules: it
 * should change nothing about how Metro treats the module.
 */
function decorate(c: Choices, source: string): string {
  if (!c.chance(0.25)) {
    return source;
  }
  const decoration = c.pick([
    // Strings Metro's own output and runtime use, in places they mean nothing.
    '// __d(function () {}, 0, []); __r(0);\n',
    "const _dependencyMap = ['x'];\n",
    'const __fuzzShadow = {require: 1, module: 2, exports: 3, global: 4};\n',
    '/* //# sourceMappingURL=data:application/json;base64,e30= */\n',
    "const url = '//# sourceURL=fake.js';\n",
    'const s = "\\u2028\\u2029 line separators \\ud800 lone surrogate";\n',
    "const emoji = '🚇 metro ✨';\n",
    "const rtl = '\u202Ereversed\u202C';\n",
    '// ) a trailing comment with a parenthesis )\n',
    `const nested = ${'['.repeat(40)}${']'.repeat(40)};\n`,
    `const long = '${'x'.repeat(5000)}';\n`,
    'label: for (;;) { break label; }\n',
    'const keys = {default: 1, class: 2, import: 3, export: 4};\n',
    'const r = /[/]\\/(?<name>x)/u;\n',
    "const t = `${`${'nested'}`}`;\n",
  ]);
  const crlf = c.chance(0.2);
  const bom = c.chance(0.1);
  const text = c.chance(0.5) ? decoration + source : source + decoration;
  return (bom ? '\uFEFF' : '') + (crlf ? text.replace(/\n/g, '\r\n') : text);
}

/**
 * Contents that a build should reject, or that sit at the edge of what Metro
 * accepts. Every server must reject (or accept) them exactly as a fresh build
 * does, and recover when they are fixed.
 */
export function generateHostile(c: Choices, context: ModuleContext): Content {
  const valid = generateModule(c, context);
  return c.pick<() => Content>([
    // Syntax errors.
    () => valid.slice(0, Math.max(1, Math.floor(valid.length / 2))),
    () => valid + '\n}\n',
    () => valid + '\nconst = ;\n',
    () => "const s = 'unterminated;\n" + valid,
    () => '/* unterminated comment\n' + valid,
    () => 'const t = `unterminated ${template\n' + valid,
    () => valid + '\nlet duplicate; let duplicate;\n',
    () => valid + '\nexport default 1;\nexport default 2;\n',
    () => valid + '\nwith (Math) { max(1, 2); }\n',
    () => valid + '\nconst octal = 010;\n',
    () => valid + '\nfunction f() { import x from "./a"; }\n',
    () => valid + '\nconst jsx = <div>{</div>;\n',
    // Source control conflict markers.
    () =>
      `<<<<<<< HEAD\n${valid}=======\n${generateModule(c, context)}>>>>>>> branch\n`,
    // Strings the default transformer reserves.
    () => valid + "\nconst reserved = '_$$_METRO_MODULE_ID';\n",
    () => valid + '\n// _$$_METRO_ in a comment\n',
    // Dependencies Metro can't collect.
    () => valid + "\nconst dynamic = require('./' + 'a');\n",
    () => valid + "\nrequire('./a', './b');\n",
    () => valid + '\nimport(`./${"a"}`);\n',
    () => valid + '\nrequire.context();\n',
    () => valid + '\nrequire.resolveWeak(42);\n',
    // Semantic errors that only bite at runtime.
    () => valid + '\nundefinedVariable.property;\n',
    () => valid + "\nthrow new Error('module throws at init');\n",
    () =>
      valid +
      '\nObject.defineProperty(exports, "trap", {get() { throw new Error("getter"); }, enumerable: true});\n',
    // Not UTF-8, or not text at all.
    () => ({base64: Buffer.from(valid, 'utf16le').toString('base64')}),
    () => ({
      base64: Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x28, 0xa0, 0xa1]).toString(
        'base64',
      ),
    }),
    () => valid.replace(/;/g, '\0;'),
    () => ({base64: Buffer.from(valid, 'latin1').toString('base64')}),
    () => '',
    () => '\uFEFF',
    () => valid.replace(/\n/g, '\r'),
    () => `${'('.repeat(3000)}1${')'.repeat(3000)};\n`,
  ])();
}

export function generateJson(c: Choices): string {
  return c.pick([
    () => JSON.stringify({token: token(c), list: [1, 'two', null]}),
    () => JSON.stringify([token(c)]),
    () => JSON.stringify(token(c)),
    () => '{"unterminated": ',
    () => '{"trailing": 1,}',
    () => '{"reserved": "_$$_METRO_"}',
    () => '',
    () => '\uFEFF{"bom": true}',
    () => '// comment\n{"a": 1}',
  ])();
}

// Valid 1x1 and 2x2 PNGs.
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PNG_2X2 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNk+M/AwMDAxMDAwMAAAA0YAQXr8E3vAAAAAElFTkSuQmCC';

export function generateAsset(c: Choices): Content {
  return c.weighted([
    [6, {base64: PNG_1X1}],
    [3, {base64: PNG_2X2}],
    // Truncated, empty and mislabelled.
    [1, {base64: PNG_1X1.slice(0, 20)}],
    [1, ''],
    [1, 'not an image'],
    [1, {base64: Buffer.from('GIF89a').toString('base64')}],
  ]);
}

export function generatePackageJson(
  c: Choices,
  name: string,
  files: ReadonlyArray<string>,
  mayBreak: boolean,
): string {
  const target = () =>
    files.length > 0 && c.chance(0.85)
      ? './' + c.pick(files)
      : c.pick(['./missing.js', './', '.', '../outside.js', 'no-dot-slash.js']);
  const pkg: {[key: string]: unknown} = {};
  if (!mayBreak || c.chance(0.95)) {
    pkg.name =
      !mayBreak || c.chance(0.9)
        ? name
        : c.pick(['', 'other-name', '@bad/', 42]);
  }
  if (c.chance(0.6)) {
    pkg.main = target();
  }
  if (c.chance(0.2)) {
    pkg['react-native'] = target();
  }
  if (c.chance(0.25)) {
    pkg.browser = c.chance(0.5)
      ? target()
      : {[target()]: c.chance(0.3) ? false : target()};
  }
  if (c.chance(0.45)) {
    const conditions = () =>
      c.chance(0.4)
        ? target()
        : Object.fromEntries(
            c
              .list(4, 0.6, () => [
                c.pick([
                  'import',
                  'require',
                  'react-native',
                  'browser',
                  'default',
                  'custom',
                  'ios',
                  'types',
                ]),
                c.chance(0.1) ? null : target(),
              ])
              .concat(c.chance(0.7) ? [['default', target()]] : []),
          );
    pkg.exports = c.chance(0.3)
      ? conditions()
      : Object.fromEntries(
          c.list(4, 0.7, () => [
            c.pick([
              '.',
              './sub',
              './*',
              './lib/*',
              './internal',
              './package.json',
              'no-dot',
            ]),
            c.chance(0.1) ? null : conditions(),
          ]),
        );
  }
  if (c.chance(0.15)) {
    pkg.imports = {'#internal': target(), '#*': './*'};
  }
  if (mayBreak && c.chance(0.05)) {
    return '{"name": "broken", ';
  }
  return JSON.stringify(pkg, null, c.chance(0.5) ? 2 : undefined);
}

/**
 * Text an app might log: ordinary messages, format specifiers, long lines,
 * and text with control characters and escape sequences in it.
 */
export function generateLogText(c: Choices): string {
  return c.weighted<() => string>([
    [6, () => `message ${token(c)}`],
    [2, () => `🚇 café ${token(c)} שלום 中文`],
    [1, () => `%s %d %o %% ${token(c)}`],
    [1, () => `long ${token(c)} ` + 'x'.repeat(c.pick([200, 5000]))],
    [1, () => `multi\nline ${token(c)}\n\tindented`],
    [1, () => `{"json": ${JSON.stringify(token(c))}}`],
    [1, () => `\u001b[31mred ${token(c)}\u001b[0m`],
    [1, () => `\u001b[2Aup and \u001b[2Kerase ${token(c)}`],
    [1, () => `\u001b[2J\u001b[Hclear ${token(c)}`],
    [1, () => `carriage\rreturn ${token(c)}`],
    [1, () => `back\bspace \u0007bell ${token(c)}`],
    [1, () => `\u001b]0;title ${token(c)}\u0007`],
    [1, () => `nul\u0000byte ${token(c)}`],
    [1, () => `\u202ereversed ${token(c)} \ud800 lone surrogate`],
  ])();
}
