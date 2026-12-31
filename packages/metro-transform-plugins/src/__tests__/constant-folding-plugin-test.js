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

'use strict';

const {compare, transformToAst} = require('../__mocks__/test-helpers');
const constantFoldingPlugin = require('../constant-folding-plugin');
const generate = require('@babel/generator').default;
const nullishCoalescingOperatorPlugin =
  // $FlowFixMe[untyped-import] @babel/plugin-syntax-nullish-coalescing-operator (in OSS only)
  require('@babel/plugin-syntax-nullish-coalescing-operator').default;
const vm = require('node:vm');

describe('constant expressions', () => {
  test('can optimize conditional expressions with constant conditions', () => {
    const code = `
      a(
        'production' == "production",
        'production' !== 'development',
        false && 1 || 0 || 2,
        true || 3,
        'android' === 'ios' ? null : {},
        'android' === 'android' ? {a: 1} : {a: 0},
        'foo' === 'bar' ? b : c,
        f() ? g() : h(),
      );
    `;

    const expected = `
      a(true, true, 2, true, {}, {a: 1}, c, f() ? g() : h());
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('can optimize ternary expressions with constant conditions', () => {
    const code = `
       var a = true ? 1 : 2;
       var b = 'android' == 'android'
         ? ('production' != 'production' ? 'a' : 'A')
         : 'i';
    `;

    const expected = `
      var a = 1;
      var b = 'A';
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('can optimize logical operator expressions with constant conditions', () => {
    const code = `
      var a = true || 1;
      var b = 'android' == 'android' &&
        'production' != 'production' || null || "A";
    `;

    const expected = `
      var a = true;
      var b = "A";
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('can optimize logical operators with partly constant operands', () => {
    const code = `
      var a = "truthy" || z();
      var b = "truthy" && z();
      var c = null && z();
      var d = null || z();
      var e = !1 && z();
      var f = z() && undefined || undefined;
    `;

    const expected = `
      var a = "truthy";
      var b = z();
      var c = null;
      var d = z();
      var e = false;
      var f = z() && undefined || undefined;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('folds null coalescing operator', () => {
    const code = `
      var a = undefined ?? u();
      var b = null ?? v();
      var c = false ?? w();
      var d = 0 ?? x();
      var e = NaN ?? x();
      var f = "truthy" ?? z();
    `;

    const expected = `
      var a = u();
      var b = v();
      var c = false;
      var d = 0;
      var e = NaN;
      var f = "truthy";
    `;

    compare(
      [constantFoldingPlugin, nullishCoalescingOperatorPlugin],
      code,
      expected,
    );
  });

  test('can remode an if statement with a falsy constant test', () => {
    const code = `
      if ('production' === 'development' || false) {
        var a = 1;
      }
    `;

    compare([constantFoldingPlugin], code, '');
  });

  test('keeps the declaration of a var in a removed branch that is used elsewhere', () => {
    const code = `
      if ('production' === 'development') {
        var a = 1;
        for (var i = 0; i < 3; i++) {}
      }
      if (true) {
        f();
      } else {
        var b = 1, c = 2;
      }
      if (x) {
        g();
      } else if (false) {
        var d;
      }
      export function h() {
        if (false) {
          var k = 1;
        }
        return k;
      }
      use(a, i, b, d);
      c = 3;
    `;

    const expected = `
      var a, i, b, c, d;
      {
        f();
      }
      if (x) {
        g();
      }
      export function h() {
        var k;
        return k;
      }
      use(a, i, b, d);
      c = 3;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('keeps the declaration of a var declared in more than one removed branch', () => {
    const code = `
      if (false) {
        var a = 1;
      }
      if (false) {
        var a = 2;
      }
      if (true) {
      } else {
        var b = 1;
      }
      if (true) {
      } else {
        var b = 2;
      }
      use(a, b);
    `;

    const expected = `
      var a, b;
      {}
      {}
      use(a, b);
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test.each([
    [
      'a branch without braces',
      'if (false) var a = 1; use(a);',
      'var a; use(a);',
    ],
    [
      'a catch clause whose param has the same name',
      'function f() { if (false) { try {} catch (a) { var a = 1; } } return a; } use(f);',
      'function f() { var a; return a; } use(f);',
    ],
    [
      'a catch clause with the same param, around the branch',
      'function f() { try {} catch (a) { if (false) { var a = 1; } } return a; } use(f);',
      'function f() { var a; try {} catch (a) {} return a; } use(f);',
    ],
    [
      'a function expression with the same name',
      'use(function g() { if (false) { var g = 1; } return g; });',
      'use(function g() { var g; return g; });',
    ],
    [
      'a function expression with the same name that is assigned to',
      'use(function g() { if (false) { var g; } g = 2; return g; });',
      'use(function g() { var g; g = 2; return g; });',
    ],
  ])(
    'keeps the declaration of a removed var used elsewhere, in %s',
    (_, code, expected) => {
      compare([constantFoldingPlugin], code, expected);
    },
  );

  test.each([
    [
      'a param with the same name',
      'function f(a) { if (false) { var a = 1; } return a; } use(f);',
      'function f(a) { return a; } use(f);',
    ],
    [
      'a var only used in a nested function in the branch',
      'if (false) { (function () { var c; }); } use(c);',
      'use(c);',
    ],
    [
      'a function expression with the same name that does not use it',
      'use(function g() { if (false) { var g = 1; } return 0; });',
      'use(function g() { return 0; });',
    ],
  ])(
    'does not keep the declaration of a removed var for %s',
    (_, code, expected) => {
      compare([constantFoldingPlugin], code, expected);
    },
  );

  test('does not fold non-literal void expressions', () => {
    const code = `
      void obj.prop;
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test.each([
    ['a parameter', '(function (undefined) { return void 0; })(123);'],
    [
      'an enclosing parameter',
      '(function (undefined) { return () => void 0; })(123)();',
    ],
    [
      'a lexical binding in its temporal dead zone',
      '(() => { const value = void 0; let undefined = 123; return value; })();',
    ],
  ])('preserves void when undefined is shadowed by %s', (_name, code) => {
    const ast = transformToAst([constantFoldingPlugin], code, {});
    expect(vm.runInNewContext(generate(ast).code)).toBeUndefined();
  });

  test('folds literal void to undefined when it is not shadowed', () => {
    compare([constantFoldingPlugin], 'void 0;', 'undefined;');
  });

  test('folds literal void expressions', () => {
    const code = `
      if (void 0) {
        foo();
      }
    `;

    compare([constantFoldingPlugin], code, '');
  });

  test('can optimize if-else-branches with constant conditions', () => {
    const code = `
      if ('production' == 'development') {
        var a = 1;
        var b = a + 2;
      } else if ('development' == 'development') {
        var a = 3;
        var b = a + 4;
      } else {
        var a = 'b';
      }
    `;

    const expected = `
      {
        var a = 3;
        var b = 7;
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('can optimize nested if-else constructs', () => {
    const code = `
      if ('ios' === "android") {
        if (true) {
          require('a');
        } else {
          require('b');
        }
      } else if ('android' === 'android') {
        if (true) {
          require('c');
        } else {
          require('d');
        }
      }
    `;

    const expected = `
      {
        {
          require('c');
        }
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('folds if expressions with variables', () => {
    const code = `
      var x = 3;

      if (x - 3) {
        require('a');
      }
    `;

    const expected = `
      var x = 3;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('folds logical expressions with variables', () => {
    const code = `
      var x = 3;
      var y = (x - 3) || 4;
      var z = (y - 4) && 4;
    `;

    const expected = `
      var x = 3;
      var y = 4;
      var z = 0;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('wipes unused functions', () => {
    const code = `
      var xUnused = function () {
        console.log(100);
      };

      var yUnused = () => {
        console.log(200);
      };

      function zUnused() {
        console.log(300);
      }

      var xUsed = () => {
        console.log(400);
      };

      var yUsed = function () {
        console.log(500);
      };

      function zUsed() {
        console.log(600);
      }

      (() => {
        console.log(700);
      })();

      xUsed();
      yUsed();
      zUsed();
    `;

    const expected = `
      var xUsed = () => {
        console.log(400);
      };

      var yUsed = function() {
        console.log(500);
      };

      function zUsed() {
        console.log(600);
      }

      (() => {
        console.log(700);
      })();

      xUsed();
      yUsed();
      zUsed();
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not wipe unused functions whose bindings are reassigned', () => {
    const code = `
      export function load() {
        let cleanup = () => {};
        cleanup = null;

        var handler = function () {};
        handler = null;

        function callback() {}
        callback = null;

        function retry() {
          retry = null;
        }
        retry = null;
      }
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('wipes unused functions that only reassign themselves', () => {
    const code = `
      function _devOnly() {
        const data = require('dev-only');
        _devOnly = function () {
          return data;
        };
        return data;
      }

      var _lazy = function () {
        _lazy = null;
      };
    `;

    compare([constantFoldingPlugin], code, '');
  });

  test('recursively strips off functions', () => {
    const code = `
      function x() {}

      if (false) {
        x();
      }
    `;

    compare([constantFoldingPlugin], code, '');
  });

  test('verifies that mixes of variables and functions properly minifies', () => {
    const code = `
      var x = 2;
      var y = () => x - 2;

      if (x) {
        z();
      }
    `;

    const expected = `
      var x = 2;

      {
        z();
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not mess up with negative numbers', () => {
    const code = `
      var plusZero = +0;
      var zero = 0;
      var minusZero = -0;
      var plusOne = +1;
      var one = 1;
      var minusOne = -1;
    `;

    const expected = `
      var plusZero = 0;
      var zero = 0;
      var minusZero = -0;
      var plusOne = 1;
      var one = 1;
      var minusOne =- 1;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not mess up default exports', () => {
    const nonChanged = [
      'export default function () {}',
      'export default () => {}',
      'export default class {}',
      'export default 1',
    ];

    nonChanged.forEach((test: string) =>
      compare([constantFoldingPlugin], test, test),
    );
  });

  test('will not throw on evaluate exception', () => {
    const nonChanged = `
      Object({ 'toString': 0 } + '');
    `;

    compare([constantFoldingPlugin], nonChanged, nonChanged);
  });

  test('does not confuse function identifiers with variables in inner scope', () => {
    const code = `
      export function foo() {
        let foo;
      }
    `;

    const expected = `
      export function foo() {
        let foo;
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not transform optional chained call into `undefined`', () => {
    const code = `foo?.();`;

    const expected = `foo?.();`;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not transform `void` prefixed optional chained call into `undefined`', () => {
    const code = `void foo?.();`;

    const expected = `void foo?.();`;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not drop side effects from the leading operands of a sequence', () => {
    const code = `
      if ((i++, false)) {
        a();
      }
      var b = (delete o.x, true) ? 1 : 2;
      var c = (new Foo(), null) || 3;
      var d = (--j, 1) + 2;
      var h = (tag\`x\`, 0) || 4;
      async function e() {
        if ((await f, false)) {}
      }
      function* g() {
        if ((yield, false)) {}
      }
      export {e, g};
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('does not drop import() parsed as ImportExpression from a sequence', () => {
    const createImportExpressions = () => ({
      manipulateOptions(
        _: unknown,
        parserOpts: {createImportExpressions?: boolean},
      ) {
        parserOpts.createImportExpressions = true;
      },
    });
    const code = `
      if ((import('./a'), true)) {
        a();
      }
    `;

    compare([createImportExpressions, constantFoldingPlugin], code, code);
  });

  test('folds a sequence whose leading operands have no side effects', () => {
    const code = `
      var a = (0, 'production' !== 'production') ? 1 : 2;
    `;

    const expected = `
      var a = 2;
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('does not fold arithmetic on destructured object bindings', () => {
    const code = `
      const O = {e: 80};
      export function f() {
        const {e} = O;
        return e + 1;
      }
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('does not fold to non-finite numbers from destructured bindings', () => {
    const code = `
      const SHAPE = {lo: 80, hi: 85, scale: 2.8};
      export function f() {
        const {lo, hi, scale} = SHAPE;
        return (hi - lo) * scale;
      }
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('does not fold conditionals on destructured object bindings', () => {
    const code = `
      const O = {flag: false};
      export function f() {
        const {flag} = O;
        return flag ? 1 : 2;
      }
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('does not fold logical expressions on destructured object bindings', () => {
    const code = `
      const O = {flag: false};
      export function f() {
        const {flag} = O;
        return flag || 3;
      }
    `;

    compare([constantFoldingPlugin], code, code);
  });

  test('does not fold a var assigned only inside a nested if block', () => {
    const code = `
      function f(x, y) {
        if (x) {
          var a = true;
        }
        if (y) {
          return a ? 'yes' : 'no';
        }
      }
      module.exports = f;
    `;

    compare([constantFoldingPlugin], code, code);

    const ast = transformToAst([constantFoldingPlugin], code, {});
    const transformed = generate(ast).code;
    expect(
      vm.runInNewContext(`${transformed}\nf(false, true);`, {
        module: {exports: null},
      }),
    ).toBe('no');
    expect(
      vm.runInNewContext(`${transformed}\nf(true, true);`, {
        module: {exports: null},
      }),
    ).toBe('yes');
  });

  test.each([
    [
      'a braceless if branch',
      `
        export function f(x) {
          if (x) var a = true;
          return a ? 'yes' : 'no';
        }
      `,
    ],
    [
      'a sibling block via logical, binary, and unary expressions',
      `
        export function f(x, y) {
          if (x) {
            var a = 1;
          }
          if (y) {
            return [a || 2, a + 1, !a, typeof a];
          }
        }
      `,
    ],
    [
      'a different switch case',
      `
        export function f(x) {
          switch (x) {
            case 1:
              var a = true;
              break;
            case 2:
              return a ? 'yes' : 'no';
          }
        }
      `,
    ],
    [
      'a fallthrough switch case',
      `
        export function f(x) {
          switch (x) {
            case 1:
              var a = true;
            case 2:
              return a ? 'yes' : 'no';
          }
        }
      `,
    ],
    [
      'a try block read in catch',
      `
        export function f(g) {
          try {
            g();
            var a = true;
          } catch (e) {
            return a ? 'yes' : 'no';
          }
        }
      `,
    ],
    [
      'a while loop read in a sibling block',
      `
        export function f(x, y) {
          while (x) {
            var a = true;
            break;
          }
          if (y) {
            return a ? 'yes' : 'no';
          }
        }
      `,
    ],
    [
      'a labeled block that may break early',
      `
        export function f(x, y) {
          label: {
            if (x) {
              break label;
            }
            var a = true;
          }
          if (y) {
            return a ? 'yes' : 'no';
          }
        }
      `,
    ],
    [
      'a transitive binding initialized from an unreached var',
      `
        export function f(x, y) {
          if (x) {
            var a = true;
          }
          if (y) {
            const b = a;
            return b ? 'yes' : 'no';
          }
        }
      `,
    ],
  ])('does not fold a var initialized in %s', (_name, code) => {
    compare([constantFoldingPlugin], code, code);
  });

  test('does not fold a var from a dead branch before it is hoisted', () => {
    const code = `
      export function f(x) {
        if (false) {
          var a = 1;
        }
        if (x) {
          return a + 1;
        }
      }
    `;

    const expected = `
      export function f(x) {
        var a;
        if (x) {
          return a + 1;
        }
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });

  test('still folds a var that is guaranteed to be initialized before use', () => {
    const code = `
      export function f(x) {
        if (x) {
          var a = true;
          return a ? 'yes' : 'no';
        }
        switch (x) {
          case 1:
            var b = true;
            return b ? 'one' : 'other';
        }
        for (var c = true; x; ) {
          return c ? 'loop' : 'none';
        }
        var d = true,
          e = d ? 1 : 2;
        return e;
      }
    `;

    const expected = `
      export function f(x) {
        if (x) {
          var a = true;
          return 'yes';
        }
        switch (x) {
          case 1:
            var b = true;
            return 'one';
        }
        for (var c = true; x; ) {
          return 'loop';
        }
        var d = true,
          e = 1;
        return e;
      }
    `;

    compare([constantFoldingPlugin], code, expected);
  });
});
