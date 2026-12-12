/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @flow strict-local
 * @oncall react_native
 */

import type {Dependency} from 'metro/private/ModuleGraph/worker/collectDependencies';

import collectDependencies from 'metro/private/ModuleGraph/worker/collectDependencies';

const {compare, transformToAst} = require('../__mocks__/test-helpers');
const importExportPlugin = require('../import-export-plugin');
// $FlowFixMe[untyped-import] @babel/code-frame
const {codeFrameColumns} = require('@babel/code-frame');
const generate = require('@babel/generator').default;
const vm = require('node:vm');

const opts = {
  importAll: '_$$_IMPORT_ALL',
  importDefault: '_$$_IMPORT_DEFAULT',
};

function evaluateModules(
  sources: {[id: string]: string},
  lowerLexicals: boolean = false,
) {
  type Namespace = {[key: string]: $FlowFixMe};
  const cache = new Map<string, Namespace>();
  function load(id: string): Namespace {
    const cached = cache.get(id);
    if (cached != null) {
      return cached;
    }
    const namespace: Namespace = {};
    cache.set(id, namespace);
    const ast = transformToAst(
      [importExportPlugin],
      sources[id],
      lowerLexicals ? {...opts, isAcyclic: false} : opts,
    );
    if (lowerLexicals) {
      // Model Hermes builds that do not emit native lexical TDZ checks.
      for (const node of ast.program.body) {
        if (node.type === 'VariableDeclaration') {
          node.kind = 'var';
        }
      }
    }
    const code = generate(ast).code;
    const context: {[key: string]: unknown} = {
      exports: namespace,
      require: load,
    };
    context[opts.importAll] = (name: string) => {
      const source = load(name);
      return source.__esModule ? source : {...source, default: source};
    };
    context[opts.importDefault] = (name: string) => load(name).default;
    vm.runInNewContext('"use strict";\n' + code, context);
    return namespace;
  }
  return load('entry');
}

test('publishes hoisted functions before dependencies and variables as initialized', () => {
  const entry = evaluateModules({
    entry: `
      import {early, read} from 'reader';
      export function answer() { return 42; }
      export var value = 1;
      export const result = [early, read()];
    `,
    reader: `
      import {answer, value} from 'entry';
      export const early = [answer(), value];
      export function read() { return value; }
    `,
  });
  expect(entry.result).toEqual([[42, undefined], 1]);
});

test('a hoisted function can read an already initialized import during a cycle', () => {
  const entry = evaluateModules({
    entry: `
      import {value, result} from 'reader';
      export function read() { return value; }
      export {result};
    `,
    reader: `
      import {read} from 'entry';
      export const value = 42;
      export const result = read();
    `,
  });
  expect(entry.result).toBe(42);
});

test('a cyclic re-export reads the source even before its require returns', () => {
  const entry = evaluateModules({
    entry: `export {value, result} from 'source';`,
    source: `
      import {value as forwarded} from 'entry';
      export const value = 42;
      export const result = forwarded;
    `,
  });
  expect(entry.result).toBe(42);
});

test('export helpers do not shadow generated module names', () => {
  const entry = evaluateModules({
    entry: `
      export {default as named} from './export-3';
      export const a = 1;
      export const b = 2;
    `,
    './export-3': `export default 'value';`,
  });
  expect(entry.named).toBe('value');
});

test('an early read of an uninitialized lexical binding still throws', () => {
  expect(() =>
    evaluateModules({
      entry: `import 'reader'; export const value = 42;`,
      reader: `import {value} from 'entry'; export const result = value;`,
    }),
  ).toThrow(/before initialization/);
});

test('guards each cyclic lexical until initialized, even without engine TDZ checks', () => {
  const entry = evaluateModules(
    {
      entry: `
      import {inspect} from 'reader';
      export let first = undefined, second = inspect();
      export const result = [second, inspect()];
    `,
      reader: `
      import {first, second} from 'entry';
      export function inspect() {
        const initialized = first === undefined;
        try { return [initialized, second]; }
        catch (error) { return [initialized, error.name]; }
      }
    `,
    },
    true,
  );
  expect(entry.result).toEqual([
    [true, 'ReferenceError'],
    [true, [true, 'ReferenceError']],
  ]);
});

test('a cyclic star enumerates immutable var bindings before they initialize', () => {
  const entry = evaluateModules({
    entry: `
      import {read} from 'reader';
      export var value = 42;
      export const result = read();
    `,
    reader: `
      import {value} from 'barrel';
      export function read() { return value; }
    `,
    barrel: `export * from 'entry';`,
  });
  expect(entry.result).toBe(42);
});

test('multiple aliases of the same import stay live', () => {
  const entry = evaluateModules({
    entry: `
      import {value} from 'source';
      export {value, value as default};
      export {change} from 'source';
    `,
    source: `export let value = 0; export function change() { value++; }`,
  });
  entry.change();
  expect(entry.value).toBe(1);
  expect(entry.default).toBe(1);
});

test('direct eval keeps import locals without freezing ordinary references', () => {
  const entry = evaluateModules({
    entry: `
      import current, {value, change} from 'source';
      const before = eval('[current, value]');
      change();
      export const result = [before, current, value];
    `,
    source: `
      export let value = 0;
      export {value as default};
      export function change() { value++; }
    `,
  });
  expect(entry.result).toEqual([[0, 0], 1, 1]);
});

test('omits ambiguous stars even for equal values, retaining diamonds and explicit names', () => {
  const entry = evaluateModules({
    entry: `
      export * from 'left';
      export * from 'right';
      export * from 'left';
      export const chosen = 'explicit';
    `,
    left: `export * from 'source'; export const conflict = 1, chosen = 'left';`,
    right: `export * from 'source'; export const conflict = 1, chosen = 'right';`,
    source: `export var fixed = 1; export let live = 2; export function change() { live++; }`,
  });
  expect('conflict' in entry).toBe(false);
  expect(entry.chosen).toBe('explicit');
  expect(entry.fixed).toBe(1);
  entry.change();
  expect(entry.live).toBe(3);
});

test('default aliases are live and calls, optional calls and tags are unbound', () => {
  const entry = evaluateModules({
    entry: `
      import fn, {default as alias, change} from 'barrel';
      const first = fn();
      change();
      export const result = [first, fn(), alias?.(), fn\`tag\`];
    `,
    barrel: `export {default, change} from 'source';`,
    source: `
      let fn = () => 1;
      export {fn as default};
      export function change() { fn = function() { return this === undefined ? 2 : 0; }; }
    `,
  });
  expect(entry.result).toEqual([1, 2, 2, 2]);
});

test('default interop does not enumerate unrelated CommonJS getters', () => {
  const entry = evaluateModules({
    entry: `import api from 'cjs'; export const result = api.answer;`,
    cjs: `
      exports.answer = 42;
      Object.defineProperty(exports, "unused", {
        enumerable: true,
        get() { throw new Error("unrelated getter"); }
      });
    `,
  });
  expect(entry.result).toBe(42);
});

test('correctly transforms and extracts "import" statements', () => {
  const code = `
    import v from 'foo';
    import * as w from 'bar';
    import {x} from 'baz';
    import {y as z} from 'qux';
    import 'side-effect';
  `;

  const expected = `
    var _foo = require('foo');
    var w = _$$_IMPORT_ALL('bar');
    var _baz = require('baz');
    var _qux = require('qux');
    require('side-effect');
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     import v from 'foo';
        |     ^^^^^^^^^^^^^^^^^^^^ dep #0 (foo)
    > 3 |     import * as w from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^ dep #1 (bar)
    > 4 |     import {x} from 'baz';
        |     ^^^^^^^^^^^^^^^^^^^^^^ dep #2 (baz)
    > 5 |     import {y as z} from 'qux';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #3 (qux)
    > 6 |     import 'side-effect';
        |     ^^^^^^^^^^^^^^^^^^^^^ dep #4 (side-effect)"
  `);
});

test('correctly transforms complex patterns', () => {
  const code = `
    import 'first-with-side-effect';
    import a, * as b from 'second';
    import c, {d as e, f} from 'third';
    import {g, h} from 'third';
    import 'fourth-with-side-effect';
    import {i} from 'fifth';
  `;

  const expected = `
    require('first-with-side-effect');
    var _second = require('second');
    var b = _$$_IMPORT_ALL('second');
    var _third = require('third');
    var _third2 = require('third');
    require('fourth-with-side-effect');
    var _fifth = require('fifth');
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     import 'first-with-side-effect';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (first-with-side-effect)
    > 3 |     import a, * as b from 'second';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #1 (second)
    > 3 |     import a, * as b from 'second';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #1 (second)
    > 4 |     import c, {d as e, f} from 'third';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #2 (third)
    > 5 |     import {g, h} from 'third';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #2 (third)
    > 6 |     import 'fourth-with-side-effect';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #3 (fourth-with-side-effect)
    > 7 |     import {i} from 'fifth';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^ dep #4 (fifth)"
  `);
});

test('hoists declarations to the top', () => {
  const code = `
    foo();
    import {foo} from 'bar';
  `;

  const expected = `
    var _bar = require('bar');
    (0, _bar.foo)();
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 3 |     import {foo} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('exports members of another module directly from an import (as named)', () => {
  const code = `
    export {default as foo} from 'bar';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "foo", {
      enumerable: true,
      get: function () {
        return _readDefault(_load());
      }
    });
    function _readDefault(source) {
      return source && source.__esModule ? source.default : source;
    }
    function _load() {
      return _bar || require('bar');
    }
    var _bar = _load();
    Object.getOwnPropertyDescriptor(exports, "foo").get.__metroBinding = [_bar, "default"];
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     export {default as foo} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('exports members of another module directly from an import (as default)', () => {
  const code = `
    export {foo as default, baz} from 'bar';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "default", {
      enumerable: true,
      get: function () {
        return _load().foo;
      }
    });
    Object.defineProperty(exports, "baz", {
      enumerable: true,
      get: function () {
        return _load().baz;
      }
    });
    function _load() {
      return _bar || require('bar');
    }
    var _bar = _load();
    Object.getOwnPropertyDescriptor(exports, "default").get.__metroBinding = [_bar, "foo"];
    Object.getOwnPropertyDescriptor(exports, "baz").get.__metroBinding = [_bar, "baz"];
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     export {foo as default, baz} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('exports named members', () => {
  const code = `
    export const foo = 'bar';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    const foo = 'bar';
    exports.foo = foo;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('renames existing `exports` declarations in module scope', () => {
  const code = `
    const exports = 'foo';
    export const bar = 'bar';
    console.log(exports, bar);
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    const _exports = 'foo';
    const bar = 'bar';
    exports.bar = bar;
    console.log(_exports, bar);
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('handles an export named "exports"', () => {
  const code = `
    export const exports = {a: 'foo'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    const _exports = {
      a: 'foo'
    };
    exports.exports = _exports;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('allows mixed esm and cjs exports', () => {
  const code = `
    export const foo = 'foo';
    exports.bar = 'bar';
    module.exports.baz = 'baz';
    export default class {}
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "default", {
      enumerable: true,
      get: function () {
        return _default;
      }
    });
    const foo = 'foo';
    exports.foo = foo;
    exports.bar = 'bar';
    module.exports.baz = 'baz';
    class _default {}
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('export default of a named class expression keeps the name local', () => {
  const code = `
    export default (class Foo {});
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    var _default = class Foo {};
    exports.default = _default;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('export default of a named function expression does not shadow a module binding', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        const foo = 'module foo';
        export default (function foo() {
          return foo;
        });
        export const moduleFoo = foo;
      `,
      opts,
    ),
  ).code;
  const context = {exports: {} as {[key: string]: $FlowFixMe}};

  vm.runInNewContext(transformedCode, context);

  expect(context.exports.moduleFoo).toBe('module foo');
  expect(context.exports.default.name).toBe('foo');
  // Inside the function, its own name still refers to the function.
  expect(context.exports.default()).toBe(context.exports.default);
});

test('exports destructured named object members', () => {
  const code = `
    export const {foo,bar} = {foo: 'bar',bar: 'baz'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "foo", {
      enumerable: true,
      get: function () {
        return foo;
      }
    });
    Object.defineProperty(exports, "bar", {
      enumerable: true,
      get: function () {
        return bar;
      }
    });
    const {
      foo,
      bar
    } = {
      foo: 'bar',
      bar: 'baz'
    };
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured renamed object members', () => {
  const code = `
    export const {foo: bar, baz} = {foo: 'bar', baz: 'baz'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "bar", {
      enumerable: true,
      get: function () {
        return bar;
      }
    });
    Object.defineProperty(exports, "baz", {
      enumerable: true,
      get: function () {
        return baz;
      }
    });
    const {
      foo: bar,
      baz
    } = {
      foo: 'bar',
      baz: 'baz'
    };
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured object rest members', () => {
  const code = `
    export const {foo, ...bar} = {foo: 'foo', bar: 'bar', baz: 'baz'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "foo", {
      enumerable: true,
      get: function () {
        return foo;
      }
    });
    Object.defineProperty(exports, "bar", {
      enumerable: true,
      get: function () {
        return bar;
      }
    });
    const {
      foo,
      ...bar
    } = {
      foo: 'foo',
      bar: 'bar',
      baz: 'baz'
    };
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured named array members', () => {
  const code = `
    export const [foo,bar] = ['bar','baz'];
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "foo", {
      enumerable: true,
      get: function () {
        return foo;
      }
    });
    Object.defineProperty(exports, "bar", {
      enumerable: true,
      get: function () {
        return bar;
      }
    });
    const [foo, bar] = ['bar', 'baz'];
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured array rest members', () => {
  const code = `
    export const [foo, ...bar] = ['foo','bar','baz'];
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "foo", {
      enumerable: true,
      get: function () {
        return foo;
      }
    });
    Object.defineProperty(exports, "bar", {
      enumerable: true,
      get: function () {
        return bar;
      }
    });
    const [foo, ...bar] = ['foo', 'bar', 'baz'];
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports members of another module directly from an import (as all)', () => {
  const code = `
    export * from 'bar';
  `;

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     export * from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('exports members of another module directly from an import (as namespace)', () => {
  const code = `
    export * as AppleIcons from 'apple-icons';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    Object.defineProperty(exports, "AppleIcons", {
      enumerable: true,
      get: function () {
        return _load();
      }
    });
    function _load() {
      return _AppleIcons || (_$$_IMPORT_ALL.early ? _$$_IMPORT_ALL.early('apple-icons') : _$$_IMPORT_ALL('apple-icons'));
    }
    var _AppleIcons = _$$_IMPORT_ALL('apple-icons');
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     export * as AppleIcons from 'apple-icons';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (apple-icons)
    > 2 |     export * as AppleIcons from 'apple-icons';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (apple-icons)
    > 2 |     export * as AppleIcons from 'apple-icons';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (apple-icons)"
  `);
});

test('places export all above explicit exports', () => {
  const code = `
    export * from 'foo';
    export {baz} from 'bar';
    const bax = 'bax';
    export default bax;
  `;

  const output = generate(
    transformToAst([importExportPlugin], code, opts),
  ).code;
  expect(output).toMatch(
    /require\('foo'\)[\s\S]*require\('bar'\)[\s\S]*const bax/,
  );
});

test('explicit exports override export all at runtime', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        export * from 'foo';
        export const overridden = 'explicit named';
        export default 'explicit default';
      `,
      opts,
    ),
  ).code;
  const context = {
    exports: {} as {[key: string]: unknown},
    require: (id: string) => {
      if (id !== 'foo') {
        throw new Error(`Unexpected module: ${id}`);
      }
      return {
        default: 'star default',
        overridden: 'star named',
        sourceOnly: 'source only',
      };
    },
  };

  vm.runInNewContext(transformedCode, context);

  expect(context.exports.__esModule).toBe(true);
  expect(context.exports.default).toBe('explicit default');
  expect(context.exports.overridden).toBe('explicit named');
  expect(context.exports.sourceOnly).toBe('source only');
});

test('export all does not re-export the default of the source', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        export * from 'foo';
      `,
      opts,
    ),
  ).code;
  const context = {
    exports: {} as {[key: string]: unknown},
    require: (id: string) => {
      if (id !== 'foo') {
        throw new Error(`Unexpected module: ${id}`);
      }
      return {
        default: 'star default',
        named: 'star named',
      };
    },
  };

  vm.runInNewContext(transformedCode, context);

  // Per the ES spec (GetExportedNames) and Node.js, `export *` re-exports
  // named exports but never the source module's default export.
  expect(context.exports.named).toBe('star named');
  expect('default' in context.exports).toBe(false);
});

test('export all does not copy an enumerable __esModule of the source', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        export * from 'foo';
      `,
      opts,
    ),
  ).code;
  const context = {
    exports: {} as {[key: string]: unknown},
    // e.g. a CommonJS module compiled by Babel in loose mode
    require: () => ({__esModule: true, named: 'star named'}),
  };

  // `__esModule` is defined read-only, so copying it throws in strict mode.
  vm.runInNewContext('"use strict";\n' + transformedCode, context);

  expect(context.exports.__esModule).toBe(true);
  expect(context.exports.named).toBe('star named');
});

test('export all as namespace includes the default of the source', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        export * as ns from 'foo';
      `,
      opts,
    ),
  ).code;
  const source = {
    __esModule: true,
    default: 'star default',
    named: 'star named',
  };
  // Faithful stand-in for metroImportAll: resolve the module via require,
  // then expose an ES module's namespace as-is (default included).
  const requireMock = (id: string) => {
    if (id !== 'foo') {
      throw new Error(`Unexpected module: ${id}`);
    }
    return source;
  };
  const exportsObj: {[key: string]: unknown} = {};
  const context: {[key: string]: unknown} = {
    exports: exportsObj,
    require: requireMock,
  };
  context[opts.importAll] = (id: string) => {
    const mod = requireMock(id);
    return mod.__esModule === true ? mod : {...mod, default: mod};
  };

  vm.runInNewContext(transformedCode, context);

  // `export * as ns` (ExportNamespaceSpecifier) creates a namespace object,
  // which per the ES spec DOES expose the source module's default export -
  // unlike bare `export *`.
  expect(exportsObj.ns).toEqual({
    __esModule: true,
    default: 'star default',
    named: 'star named',
  });
});

test('re-export dependencies evaluate before module body at runtime', () => {
  const transformedCode = generate(
    transformToAst(
      [importExportPlugin],
      `
        events.push('body');
        export {value} from 'foo';
        export * from 'bar';
      `,
      opts,
    ),
  ).code;
  const events = [];
  const context = {
    events,
    exports: {} as {[key: string]: unknown},
    require: (id: string) => {
      events.push(`require ${id}`);
      return id === 'foo' ? {value: 'foo value'} : {star: 'bar star'};
    },
  };

  vm.runInNewContext(transformedCode, context);

  expect(events).toEqual(['require foo', 'require bar', 'body']);
  expect(context.exports.value).toBe('foo value');
  expect(context.exports.star).toBe('bar star');
});

test('enables module exporting when something is exported', () => {
  const code = `
    foo();
    import {foo} from 'bar';
    export default foo;
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {
      value: true
    });
    exports.default = void 0;
    var _bar = require('bar');
    (0, _bar.foo)();
    var _default = _bar.foo;
    exports.default = _default;
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 3 |     import {foo} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('renames bindings', () => {
  const code = `
    const module = 'foo';
    let exports = 'bar';
    var global = 'baz';
    const require = {};
  `;

  const expected = `
    const _module = 'foo';
    let _exports = 'bar';
    var _global = 'baz';
    const _require = {};
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('supports `import {default as LocalName}`', () => {
  const code = `
    import {
      Platform,
      default as ReactNative,
    } from 'react-native';
  `;

  const expected = `
    var _reactNative = require('react-native');
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     import {
        |     ^^^^^^^^
    > 3 |       Platform,
        | ^^^^^^^^^^^^^^^
    > 4 |       default as ReactNative,
        | ^^^^^^^^^^^^^^^
    > 5 |     } from 'react-native';
        | ^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (react-native)"
  `);
});

function showTransformedDeps(code: string) {
  const {dependencies} = collectDependencies(
    transformToAst([importExportPlugin], code, opts),
    {
      asyncRequireModulePath: 'asyncRequire',
      dependencyMapName: null,
      dynamicRequires: 'reject',
      inlineableCalls: [opts.importAll, opts.importDefault],
      keepRequireNames: true,
      allowOptionalDependencies: false,
      unstable_allowRequireContext: false,
    },
  );

  return formatDependencyLocs(dependencies, code);
}

function formatDependencyLocs(
  dependencies: ReadonlyArray<Dependency>,
  code: string,
) {
  return (
    '\n' +
    dependencies
      .map((dep, depIndex) =>
        dep.data.locs.length
          ? dep.data.locs
              .map(loc => formatLoc(loc, depIndex, dep, code))
              .join('\n')
          : `dep #${depIndex} (${dep.name}): no location recorded`,
      )
      .join('\n')
  );
}

function adjustPosForCodeFrame(
  pos: ?(BabelSourceLocation['start'] | BabelSourceLocation['end']),
) {
  return pos ? {...pos, column: pos.column + 1} : pos;
}

function adjustLocForCodeFrame(loc: BabelSourceLocation) {
  return {
    start: adjustPosForCodeFrame(loc.start),
    end: adjustPosForCodeFrame(loc.end),
  };
}

function formatLoc(
  loc: BabelSourceLocation,
  depIndex: number,
  dep: Dependency,
  code: string,
) {
  return codeFrameColumns(code, adjustLocForCodeFrame(loc), {
    message: `dep #${depIndex} (${dep.name})`,
    linesAbove: 0,
    linesBelow: 0,
  });
}
