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

import {transformFromAstSync, transformSync} from '@babel/core';
import formatCodeFrame from 'metro/private/lib/formatCodeFrame';
import collectDependencies from 'metro/private/ModuleGraph/worker/collectDependencies';
import nullthrows from 'nullthrows';

const {compare, transformToAst} = require('../__mocks__/test-helpers');
const constantFoldingPlugin = require('../constant-folding-plugin');
const importExportPlugin = require('../import-export-plugin');
const inlinePlugin = require('../inline-plugin');
const inlineRequiresPlugin = require('../inline-requires-plugin');
const generate = require('@babel/generator').default;
const t = require('@babel/types');
const vm = require('node:vm');

const opts = {
  importAll: '_$$_IMPORT_ALL',
  importDefault: '_$$_IMPORT_DEFAULT',
};

test('correctly transforms and extracts "import" statements', () => {
  const code = `
    import v from 'foo';
    import * as w from 'bar';
    import {x} from 'baz';
    import {y as z} from 'qux';
    import 'side-effect';
  `;

  const expected = `
    var v = _$$_IMPORT_DEFAULT('foo');
    var w = _$$_IMPORT_ALL('bar');
    var x = require('baz').x;
    var z = require('qux').y;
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
    var a = _$$_IMPORT_DEFAULT('second');
    var b = _$$_IMPORT_ALL('second');
    var _third = require('third'),
        e = _third.d,
        f = _third.f;
    var c = _$$_IMPORT_DEFAULT('third');
    var _third2 = require('third'),
        g = _third2.g,
        h = _third2.h;
    require('fourth-with-side-effect');
    var i = require('fifth').i;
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
    var foo = require('bar').foo;
    foo();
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
    Object.defineProperty(exports, '__esModule', {value: true});

    var _default = _$$_IMPORT_DEFAULT('bar');
    exports.foo = _default;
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
    Object.defineProperty(exports, '__esModule', {value: true});

    var _foo = require('bar').foo;
    var _baz = require('bar').baz;
    exports.baz = _baz;
    exports.default = _foo;
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
    > 2 |     export {foo as default, baz} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)
    > 2 |     export {foo as default, baz} from 'bar';
        |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)"
  `);
});

test('exports named members', () => {
  const code = `
    export const foo = 'bar';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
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
    Object.defineProperty(exports, '__esModule', {value: true});
    const _exports = 'foo';
    const bar = 'bar';
    console.log(_exports, bar);
    exports.bar = bar;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('handles an export named "exports"', () => {
  const code = `
    export const exports = {a: 'foo'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    const _exports = {
      a: 'foo',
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
    Object.defineProperty(exports, '__esModule', {value: true});
    const foo = 'foo';
    exports.bar = 'bar';
    module.exports.baz = 'baz';
    class _default {}
    exports.foo = foo;
    exports.default = _default;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('export default of a named class expression keeps the name local', () => {
  const code = `
    export default (class Foo {});
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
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
    Object.defineProperty(exports, '__esModule', {value: true});
    const {foo,bar} = {foo: 'bar',bar: 'baz'};
    exports.foo = foo;
    exports.bar = bar;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured renamed object members', () => {
  const code = `
    export const {foo: bar, baz} = {foo: 'bar', baz: 'baz'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    const {foo: bar,baz} = {foo: 'bar', baz: 'baz'};
    exports.bar = bar;
    exports.baz = baz;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured object rest members', () => {
  const code = `
    export const {foo, ...bar} = {foo: 'foo', bar: 'bar', baz: 'baz'};
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    const {foo,...bar} = {foo: 'foo', bar: 'bar', baz: 'baz'};
    exports.foo = foo;
    exports.bar = bar;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured named array members', () => {
  const code = `
    export const [foo,bar] = ['bar','baz'];
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    const [foo,bar] = ['bar','baz'];
    exports.foo = foo;
    exports.bar = bar;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports destructured array rest members', () => {
  const code = `
    export const [foo, ...bar] = ['foo','bar','baz'];
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    const [foo,...bar] = ['foo','bar','baz'];
    exports.foo = foo;
    exports.bar = bar;
  `;

  compare([importExportPlugin], code, expected, opts);
});

test('exports members of another module directly from an import (as all)', () => {
  const code = `
    export * from 'bar';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});

    var _bar = require('bar');

    for (var _key in _bar) {
      if (_key === "default" || _key === "__esModule") continue;
      exports[_key] = _bar[_key];
    }
  `;

  compare([importExportPlugin], code, expected, opts);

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
    Object.defineProperty(exports, '__esModule', {value: true});

    var _AppleIcons = _$$_IMPORT_ALL('apple-icons');
    exports.AppleIcons = _AppleIcons;
  `;

  compare([importExportPlugin], code, expected, opts);

  expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
    "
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

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});

    var _foo = require('foo');

    for (var _key in _foo) {
      if (_key === "default" || _key === "__esModule") continue;
      exports[_key] = _foo[_key];
    }

    var _baz = require('bar').baz;
    const bax = 'bax';

    var _default = bax;

    exports.baz = _baz;
    exports.default = _default;
  `;

  compare([importExportPlugin], code, expected, opts);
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
    Object.defineProperty(exports, '__esModule', {value: true});

    var foo = require('bar').foo;
    foo();

    var _default = foo;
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
    var Platform = require('react-native').Platform;
    var ReactNative = _$$_IMPORT_DEFAULT('react-native');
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
        | ^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (react-native)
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

test('supports module string names in imports', () => {
  const code = `
    import {'brand-blue' as blue} from 'colors';
    import {'a-b' as ab, c, 'default' as d} from 'other';
    import {'default' as Theme} from 'theme';
  `;

  const expected = `
    var blue = require('colors')['brand-blue'];
    var _other = require('other'),
      ab = _other['a-b'],
      c = _other.c;
    var d = _$$_IMPORT_DEFAULT('other');
    var Theme = _$$_IMPORT_DEFAULT('theme');
  `;

  compare([importExportPlugin], code, expected, opts);
});

describe('import defer', () => {
  test('evaluates the module at each use of the namespace', () => {
    const code = `
      import defer * as ns from 'foo';
      import * as eager from 'bar';
      function read() {
        return ns.x;
      }
      use(ns, eager);
    `;

    const expected = `
      var eager = _$$_IMPORT_ALL('bar');
      function read() {
        return _$$_IMPORT_ALL('foo').x;
      }
      use(_$$_IMPORT_ALL('foo'), eager);
    `;

    compare([importExportPlugin], code, expected, opts);

    expect(showTransformedDeps(code)).toMatchInlineSnapshot(`
      "
      > 3 |       import * as eager from 'bar';
          |       ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #0 (bar)
      > 2 |       import defer * as ns from 'foo';
          |       ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #1 (foo)
      > 2 |       import defer * as ns from 'foo';
          |       ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ dep #1 (foo)"
    `);
  });

  test('exports the namespace as a getter, taking precedence over export *', () => {
    const code = `
      export {ns, ns as 'string name'};
      export default ns;
      import defer * as ns from 'foo';
      export * from 'bar';
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      var _bar = require('bar');
      for (var _key in _bar) {
        if (_key === "default" || _key === "__esModule") continue;
        exports[_key] = _bar[_key];
      }
      Object.defineProperty(exports, "ns", {
        enumerable: true,
        get: function () { return _$$_IMPORT_ALL('foo'); }
      });
      Object.defineProperty(exports, "string name", {
        enumerable: true,
        get: function () { return _$$_IMPORT_ALL('foo'); }
      });
      Object.defineProperty(exports, "default", {
        enumerable: true,
        get: function () { return _$$_IMPORT_ALL('foo'); }
      });
    `;

    compare([importExportPlugin], code, expected, opts);
  });

  test('replaces references inserted by an earlier transform', () => {
    const ast = transformToAst(
      [],
      "import defer * as ns from 'foo'; use();",
      opts,
    );
    t.traverseFast(ast, node => {
      if (node.type === 'CallExpression') {
        node.arguments.push(t.identifier('ns'));
      }
    });
    const result = transformFromAstSync(ast, '', {
      ast: true,
      babelrc: false,
      cloneInputAst: false,
      configFile: false,
      plugins: [[importExportPlugin, opts]],
    });

    expect(generate(nullthrows(result.ast)).code).toBe(
      "use(_$$_IMPORT_ALL('foo'));",
    );
  });

  test('rejects assignment to the namespace', () => {
    expect(() =>
      transformToAst(
        [importExportPlugin],
        "import defer * as ns from 'foo'; ns = null;",
        opts,
      ),
    ).toThrow('Cannot assign to the imported namespace "ns"');
  });
});

test('export defer', () => {
  // Mark the declarations as Babel >= 8.1 does, until a parser that supports
  // this syntax is available here.
  const markDeferred = () => ({
    visitor: {
      Program(path: $FlowFixMe) {
        path.node.body.forEach(node => {
          if (node.type === 'ExportNamedDeclaration') {
            node.phase = 'defer';
          }
        });
      },
    },
  });

  const code = `
    export {default as A} from 'foo';
    export {b, c as default} from 'bar';
    export * as ns from 'baz';
    export * from 'qux';
  `;

  const expected = `
    Object.defineProperty(exports, '__esModule', {value: true});
    var _qux = require('qux');
    for (var _key in _qux) {
      if (_key === "default" || _key === "__esModule") continue;
      exports[_key] = _qux[_key];
    }
    Object.defineProperty(exports, "A", {
      enumerable: true,
      get: function () { return _$$_IMPORT_DEFAULT('foo'); }
    });
    Object.defineProperty(exports, "b", {
      enumerable: true,
      get: function () { return require('bar').b; }
    });
    Object.defineProperty(exports, "default", {
      enumerable: true,
      get: function () { return require('bar').c; }
    });
    Object.defineProperty(exports, "ns", {
      enumerable: true,
      get: function () { return _$$_IMPORT_ALL('baz'); }
    });
  `;

  compare([markDeferred, importExportPlugin], code, expected, opts);

  // With live bindings, named exports are lazy re-exports, which evaluate the
  // module when one of them is first read, and `importDefault` returns an
  // object to read the default export from.
  compare(
    [markDeferred, importExportPlugin],
    `
      export {default as A, b} from 'foo';
      export * as ns from 'bar';
      export {c} from 'baz';
    `,
    `
      Object.defineProperty(exports, '__esModule', {value: true});
      _$$_LINK_EXPORTS('foo', ["A", "b"], exports, ["default", "b"]);
      Object.defineProperty(exports, "ns", {
        enumerable: true,
        get: function () { return _$$_IMPORT_ALL('bar'); }
      });
      _$$_LINK_EXPORTS('baz', ["c"], exports);
    `,
    {...opts, linkExports: '_$$_LINK_EXPORTS'},
  );

  expect(() =>
    transformToAst(
      [markDeferred, importExportPlugin],
      "export {'string name' as b} from 'foo';",
      opts,
    ),
  ).toThrow('Module string names are not supported');
});

describe('with live bindings', () => {
  const liveOpts = {
    ...opts,
    linkExports: '_$$_LINK_EXPORTS',
  };

  function run(
    code: string,
    options: Readonly<{
      ...typeof liveOpts,
      moduleSystemMarksESModule?: boolean,
    }> = liveOpts,
  ): {[key: string]: unknown} {
    const exports: {[key: string]: unknown} = {};
    const transformedCode = generate(
      transformToAst([importExportPlugin], code, options),
    ).code;
    vm.runInNewContext('"use strict";\n' + transformedCode, {exports});
    return exports;
  }

  test('exports each declaration where it is defined', () => {
    const code = `
      import {x} from 'foo';
      export {later as alias};
      export const a = 1, {b, c: [d]} = x;
      export function f() {}
      export class C {}
      export default function () {}
      const later = 2;
      if (x) {
        var nested = 1;
      }
      export {nested};
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      exports.f = f;
      exports.default = _default;
      var _foo = require('foo');
      const a = 1, {b, c: [d]} = _foo.x;
      exports.a = a;
      exports.b = b;
      exports.d = d;
      function f() {}
      class C {}
      exports.C = C;
      function _default() {}
      const later = 2;
      exports.alias = later;
      if (_foo.x) {
        var nested = 1;
      }
      exports.nested = nested;
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test('keeps comments above imports', () => {
    const code = `
      /** @license MIT */
      import {a} from 'foo';
      // Side effects
      import 'bar';
      a();
    `;

    const expected = `
      /** @license MIT */
      var _foo = require('foo');
      // Side effects
      require('bar');
      (0, _foo.a)();
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test.each([
    [
      'export let a = 1; for (const a of [1]) {}',
      'let a = 1; exports.a = a; for (const a of [1]) {}',
    ],
    [
      'export let a = 1; a: for (;;) break a;',
      'let a = 1; exports.a = a; a: for (;;) break a;',
    ],
    [
      'import * as a from "foo"; export {a};',
      'var a = _$$_IMPORT_ALL("foo"); exports.a = a;',
    ],
  ])('exports a binding where it is declared (%s)', (code, expected) => {
    compare(
      [importExportPlugin],
      `${code} f();`,
      `Object.defineProperty(exports, '__esModule', {value: true}); ${expected} f();`,
      liveOpts,
    );
  });

  test.each([
    ['export const a = 1;', true, 'const a = 1; exports.a = a;'],
    ['import "foo"; a();', false, 'require("foo"); a();'],
  ])(
    'leaves the exports for the module system to mark, and says whether to (%s)',
    (code, isESModule, expected) => {
      const out = {isESModule: !isESModule};
      compare([importExportPlugin], code, expected, {
        ...liveOpts,
        moduleSystemMarksESModule: true,
        out,
      });
      expect(out.isESModule).toBe(isESModule);
    },
  );

  test.each([
    ['export const a = 1; export default function f() {}', true],
    ['import {b} from "foo"; export const a = b;', true],
    ['import "foo"; a();', false],
    ['export * from "foo";', false],
    ['export {b} from "foo";', false],
    ['import {b} from "foo"; export {b};', false],
    ['export let a = 1; a = 2;', true],
    ['export const a = 1; exports.b = 2;', false],
    ['export const a = 1; module.exports.b = 2;', false],
    ['const exports = {}; export const a = exports;', true],
    ['export let a = 1; if (b) { a = 2; }', true],
    ['export let a = 1; export function f() { a = 2; }', false, true],
    ['export let a = 1; export function f() { [a] = [2]; }', false],
  ])(
    'says whether the module only exports values that it assigns itself, and whether it may reassign one once it has loaded (%s)',
    (code, exportsOwnValues, mayReassignExports = false) => {
      const out = {
        isESModule: false,
        exportsOwnValues: !exportsOwnValues,
        mayReassignExports: !mayReassignExports,
      };
      transformToAst([importExportPlugin], code, {
        ...liveOpts,
        moduleSystemMarksESModule: true,
        out,
      });
      expect(out).toMatchObject({exportsOwnValues, mayReassignExports});
    },
  );

  test('reads imports at each use', () => {
    const code = `
      import D, {a, b as c, 'd-e' as de, default as D2} from 'foo';
      import * as ns from 'bar';
      import Unused from 'baz';
      import {f, tag} from 'qux';
      export const all = [D, a, c, de, D2, ns, {a}];
      f(1);
      f?.();
      tag\`t\`;
      new f();
      a.b();
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      var _foo = _$$_IMPORT_DEFAULT('foo');
      var _foo2 = require('foo');
      var ns = _$$_IMPORT_ALL('bar');
      var _baz = require('baz');
      var _qux = require('qux');
      const all = [
        _foo.default,
        _foo2.a,
        _foo2.b,
        _foo2["d-e"],
        _foo.default,
        ns,
        {a: _foo2.a},
      ];
      exports.all = all;
      (0, _qux.f)(1);
      (0, _qux.f)?.();
      (0, _qux.tag)\`t\`;
      new _qux.f();
      _foo2.a.b();
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test('reads imports in JSX at each use', () => {
    const {code} = nullthrows(
      transformSync('import D, {C} from "foo"; <D><C /></D>;', {
        babelrc: false,
        configFile: false,
        parserOpts: {plugins: ['jsx']},
        plugins: [[importExportPlugin, liveOpts]],
      }),
    );
    expect(code).toBe(
      [
        'var _foo = _$$_IMPORT_DEFAULT("foo");',
        'var _foo2 = require("foo");',
        '<_foo.default><_foo2.C /></_foo.default>;',
      ].join('\n'),
    );
  });

  test('copies an import used in JSX whose imported name is not an identifier', () => {
    const {code} = nullthrows(
      transformSync('import {"d-e" as E, "f g" as F} from "foo"; <E />; F();', {
        babelrc: false,
        configFile: false,
        parserOpts: {plugins: ['jsx']},
        plugins: [[importExportPlugin, liveOpts]],
      }),
    );
    expect(code).toBe(
      [
        'var _foo = require("foo");',
        'var E = _foo["d-e"];',
        '<E />;',
        '(0, _foo["f g"])();',
      ].join('\n'),
    );
  });

  test('copies the exports that Babel imports from a JSX runtime', () => {
    const code = `
      import {jsx as _jsx, Fragment as _Fragment, other} from 'react/jsx-runtime';
      import {jsxDEV as _jsxDEV} from 'react/jsx-dev-runtime';
      import {jsx} from 'other';
      _jsx(_Fragment, {});
      _jsxDEV('a', {});
      other();
      jsx();
    `;

    const expected = `
      var _reactJsxRuntime = require('react/jsx-runtime');
      var _jsx = _reactJsxRuntime.jsx;
      var _Fragment = _reactJsxRuntime.Fragment;
      var _reactJsxDevRuntim = require('react/jsx-dev-runtime');
      var _jsxDEV = _reactJsxDevRuntim.jsxDEV;
      var _other = require('other');
      _jsx(_Fragment, {});
      _jsxDEV('a', {});
      (0, _reactJsxRuntime.other)();
      (0, _other.jsx)();
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test('copies imports from React', () => {
    const code = `
      import React, {Fragment, useState as state} from 'react';
      import * as ReactNamespace from 'react';
      function Component() {
        state(React.version);
        return ReactNamespace.createElement(Fragment);
      }
    `;

    const expected = `
      var _react = _$$_IMPORT_DEFAULT('react');
      var React = _react.default;
      var _react2 = require('react');
      var Fragment = _react2.Fragment;
      var state = _react2.useState;
      var ReactNamespace = _$$_IMPORT_ALL('react');
      function Component() {
        state(React.version);
        return ReactNamespace.createElement(Fragment);
      }
    `;

    compare([importExportPlugin], code, expected, liveOpts);
    // Not checked, because code can test for an export that React may not have.
    compare([importExportPlugin], code, expected, {...liveOpts, dev: true});
  });

  test('checks in development that copies from a JSX runtime are defined', () => {
    const code = `
      import {jsx as _jsx, jsxs as _jsxs} from 'react/jsx-runtime';
      _jsx(_jsxs);
    `;

    const expected = `
      var _reactJsxRuntime = require('react/jsx-runtime');
      var _jsx = _reactJsxRuntime.jsx;
      var _jsxs = _reactJsxRuntime.jsxs;
      if (_jsx == null || _jsxs == null)
        throw new Error("Imports from 'react/jsx-runtime' are undefined. With live bindings, they are copied when this module loads, so the runtime must not depend on this module.");
      _jsx(_jsxs);
    `;

    compare([importExportPlugin], code, expected, {...liveOpts, dev: true});
  });

  test('reads each import at the location of its reference', () => {
    const ast = nullthrows(
      transformSync(
        'import {a, f, C} from "foo";\nuse(\n  a,\n  f(),\n  <C />,\n);',
        {
          ast: true,
          babelrc: false,
          code: false,
          configFile: false,
          parserOpts: {plugins: ['jsx']},
          plugins: [[importExportPlugin, liveOpts]],
        },
      )?.ast,
    );
    const reads: Array<[?string, ?number, ?number]> = [];
    t.traverseFast(ast, node => {
      if (
        node.type === 'MemberExpression' ||
        node.type === 'JSXMemberExpression'
      ) {
        reads.push([
          // $FlowFixMe[prop-missing] Set by Babel's parser, and missing from its types
          node.loc?.identifierName,
          node.loc?.start.line,
          node.loc?.start.column,
        ]);
      }
    });
    expect(reads).toEqual([
      ['a', 3, 2],
      ['f', 4, 2],
      // Babel doesn't name JSX identifiers.
      [undefined, 5, 3],
    ]);
  });

  test('re-exports imports from where they are imported', () => {
    const code = `
      import D, {a} from 'foo';
      import E, {b as c, d} from 'bar';
      export {a, D as default};
      export {c, c as c2, E};
      c(d);
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      _$$_LINK_EXPORTS('foo', exports, ["default", "a"]);
      var _bar = require('bar');
      _$$_LINK_EXPORTS('bar', exports, ["E", "c", "c2"], ["default", "b", "b"]);
      (0, _bar.b)(_bar.d);
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test('re-exports from other modules in source order', () => {
    const code = `
      import 'first';
      export {a, b as c, default as D} from 'foo';
      export {default} from 'bar';
      export * as ns from 'baz';
      import 'last';
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      require('first');
      _$$_LINK_EXPORTS('foo', exports, ["a", "c", "D"], ["a", "b", "default"]);
      _$$_LINK_EXPORTS('bar', exports, ["default"]);
      exports.ns = _$$_IMPORT_ALL('baz');
      require('last');
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test.each([
    ["import {a} from 'foo'; a = 1;", 'a'],
    ["import * as ns from 'foo'; ns = 1;", 'ns'],
  ])('rejects assignment to an import: %s', (code, local) => {
    expect(() => transformToAst([importExportPlugin], code, liveOpts)).toThrow(
      `Cannot assign to the import "${local}"`,
    );
  });

  test('keeps inlining Platform.OS', () => {
    compare(
      [importExportPlugin, inlinePlugin],
      `
        import Platform from '../Utilities/Platform';
        export const os = Platform.OS;
      `,
      `
        Object.defineProperty(exports, '__esModule', {value: true});
        var _UtilitiesPlatfor = require('../Utilities/Platform');
        const os = "ios";
        exports.os = os;
      `,
      {...liveOpts, inlinePlatform: true, platform: 'ios'},
    );
  });

  test('lets inline requires remove unused imports', () => {
    compare(
      [importExportPlugin, inlineRequiresPlugin],
      `
        import {unused} from 'foo';
        import 'bar';
      `,
      `
        require('bar');
      `,
      liveOpts,
    );
  });

  test('exports a reassigned binding again wherever it is assigned', () => {
    const code = `
      export let count = 0;
      export {count as default};
      export function increment() {
        count++;
      }
      export function next() {
        return count++;
      }
      export function update(value) {
        count = value;
        count ??= 1;
        return ++count;
      }
    `;

    const expected = `
      var _count;
      exports.increment = increment;
      exports.next = next;
      exports.update = update;
      let count = 0;
      exports.count = count;
      exports.default = count;
      function increment() {
        exports.default = exports.count = ++count;
      }
      function next() {
        return (_count = count++, exports.default = exports.count = count, _count);
      }
      function update(value) {
        exports.default = exports.count = count = value;
        exports.default = exports.count = count ??= 1;
        return exports.default = exports.count = ++count;
      }
    `;

    const flaggedOpts = {...liveOpts, moduleSystemMarksESModule: true};
    compare([importExportPlugin], code, expected, flaggedOpts);

    const exports = run(code, flaggedOpts);
    const call = (name: string, ...args: Array<number>): unknown =>
      // $FlowFixMe[not-a-function] The module exports these as functions
      exports[name](...args);
    call('increment');
    expect([exports.count, exports.default]).toEqual([1, 1]);
    expect(call('next')).toBe(1);
    expect([exports.count, exports.default]).toEqual([2, 2]);
    expect(call('update', 3)).toBe(4);
    expect([exports.count, exports.default]).toEqual([4, 4]);
  });

  test.each([
    ['[count] = [1];'],
    ['for (count of [1]);'],
    ['var count = 1;'],
    ['(function (exports) { count = 1; })({});'],
    // Without the module system's flags, which say that it may change.
    ['(function () { count = 1; })();'],
  ])('keeps an accessor for a binding that is assigned by: %s', assignment => {
    const code = `export var count = 0; ${assignment}`;
    compare(
      [importExportPlugin],
      code,
      `
          Object.defineProperty(exports, '__esModule', {value: true});
          Object.defineProperty(exports, "count", {
            enumerable: true,
            get: function () { return count; }
          });
          var count = 0;
          ${assignment}
        `,
      liveOpts,
    );
    expect(run(code).count).toBe(1);
  });

  test('keeps exports when a later pass folds constants', () => {
    const ast = transformToAst(
      [importExportPlugin],
      'export function f() {} export const g = () => 1;',
      liveOpts,
    );
    // As in the transform worker, the next pass reuses the cached scope.
    const folded = nullthrows(
      transformFromAstSync(ast, '', {
        ast: true,
        babelrc: false,
        cloneInputAst: false,
        code: false,
        configFile: false,
        plugins: [constantFoldingPlugin],
      }).ast,
    );

    expect(generate(folded).code).toBe(
      [
        "Object.defineProperty(exports, '__esModule', {",
        '  value: true',
        '});',
        'exports.f = f;',
        'function f() {}',
        'const g = () => 1;',
        'exports.g = g;',
      ].join('\n'),
    );
  });

  test('export all follows declarations of the exports defined after it', () => {
    const code = `
      import 'foo';
      export * from 'bar';
      export * from 'baz';
      export {a, b} from 'qux';
      export function f() {}
      export let reassigned = 1;
      reassigned = 2;
      export const later = 3;
      export default 4;
    `;

    const expected = `
      Object.defineProperty(exports, '__esModule', {value: true});
      exports.default = exports.later = exports.reassigned = exports.b = exports.a = void 0;
      exports.f = f;
      require('foo');
      _$$_LINK_EXPORTS('bar', exports);
      _$$_LINK_EXPORTS('baz', exports);
      _$$_LINK_EXPORTS('qux', exports, ["a", "b"]);
      function f() {}
      let reassigned = 1;
      exports.reassigned = reassigned;
      exports.reassigned = reassigned = 2;
      const later = 3;
      exports.later = later;
      var _default = 4;
      exports.default = _default;
    `;

    compare([importExportPlugin], code, expected, liveOpts);
  });

  test('export all alone declares nothing', () => {
    compare(
      [importExportPlugin],
      "export * from 'foo'; export function f() {}",
      `
        Object.defineProperty(exports, '__esModule', {value: true});
        exports.f = f;
        _$$_LINK_EXPORTS('foo', exports);
        function f() {}
      `,
      liveOpts,
    );
  });

  test('crawls the scope of a module with no imports or exports no more than without live bindings', () => {
    const {Scope} = require('@babel/traverse');
    const crawl = jest.spyOn(Scope.prototype, 'crawl');
    const countCrawls = (code: string, options: {...}) => {
      crawl.mockClear();
      transformToAst([importExportPlugin], code, options);
      return crawl.mock.calls.length;
    };
    try {
      const commonJS = `
        const a = require('a');
        module.exports = function b() { return a; };
      `;
      expect(countCrawls(commonJS, liveOpts)).toBe(countCrawls(commonJS, opts));
      // An export is placed with the module's scope.
      for (const esModule of [
        'export const a = 1;',
        'export default function a() {}',
      ]) {
        expect(countCrawls(esModule, liveOpts)).toBeGreaterThan(
          countCrawls(esModule, opts),
        );
      }
    } finally {
      crawl.mockRestore();
    }
  });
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

function formatLoc(
  loc: BabelSourceLocation,
  depIndex: number,
  dep: Dependency,
  code: string,
) {
  return formatCodeFrame(code, loc, {
    message: `dep #${depIndex} (${dep.name})`,
    linesAbove: 0,
    linesBelow: 0,
  });
}
