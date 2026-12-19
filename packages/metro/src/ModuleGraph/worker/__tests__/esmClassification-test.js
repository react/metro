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

import {
  canDefineESModuleInterop,
  definesESModuleInterop,
  reassignsModuleExports,
} from '../esmClassification';
import {parse} from '@babel/parser';

const ast = (code: string) =>
  parse(code, {allowReturnOutsideFunction: true, sourceType: 'script'});

const defines = (code: string) => definesESModuleInterop(ast(code));
const canDefine = (code: string) => canDefineESModuleInterop(ast(code));

describe('definesESModuleInterop', () => {
  test.each([
    ["Object.defineProperty(exports, '__esModule', {value: true});", 'babel'],
    ['Object.defineProperty(exports, "__esModule", {value: !0});', 'minified'],
    [
      "Object.defineProperty(module.exports, '__esModule', {value: 1});",
      'handwritten wrapper',
    ],
    ['exports.__esModule = true;', 'loose'],
    [
      'module.exports = f, module.exports.__esModule = true, module.exports["default"] = module.exports;',
      '@babel/runtime helper',
    ],
  ])('detects the marker: %s (%s)', code => {
    expect(defines(code)).toBe(true);
  });

  test.each([
    [
      [
        'function _typeof(o) {',
        '  return module.exports = _typeof = function (o) { return typeof o; },',
        '    module.exports.__esModule = true, _typeof(o);',
        '}',
        'module.exports = _typeof, module.exports.__esModule = true;',
      ].join('\n'),
      '@babel/runtime/helpers/typeof.js',
    ],
    [
      'module.exports = {}; Object.defineProperty(module.exports, "__esModule", {value: true});',
      'later statement',
    ],
  ])('accepts a reassignment that re-sets the marker: %s (%s)', code => {
    expect(defines(code)).toBe(true);
  });

  test.each([
    [
      'Object.defineProperty(exports, "__esModule", {value: true}); exports.default = foo; module.exports = exports.default;',
      'babel-plugin-add-module-exports',
    ],
    [
      'exports.__esModule = true; function reset() { module.exports = {}; }',
      'reassignment in a function',
    ],
    ['exports.__esModule = true; module["exports"] = {};', 'computed key'],
    ['module.exports = {a: 1}; exports.__esModule = true;', 'stale exports'],
    ['exports = {}; exports.__esModule = true;', 'rebound exports'],
    ['var exports = {}; exports.__esModule = true;', 'shadowed exports'],
    [
      'var Object = {defineProperty() {}}; Object.defineProperty(exports, "__esModule", {value: true});',
      'shadowed Object',
    ],
    [
      'Object.defineProperty(exports, "__esModule", {value: true, value: 0});',
      'falsy last value',
    ],
    ['exports.__esModule = true; delete exports.__esModule;', 'delete'],
    ['exports.__esModule = true; exports.__esModule = false;', 'overwrite'],
    [
      'exports.__esModule = true; var m = module; m.exports = {};',
      'aliased module',
    ],
    ['exports.__esModule = true; for (module.exports of [{}]);', 'for-of head'],
    ['Object.freeze(exports); exports.__esModule = true;', 'frozen exports'],
    [
      'exports.__esModule = true; Object.assign(exports, {__esModule: false});',
      'Object.assign',
    ],
    [
      'exports.__esModule = true; Object.defineProperties(exports, {__esModule: {value: false}});',
      'Object.defineProperties',
    ],
    [
      'exports.__esModule = true; Object.assign(exports, {get __esModule() { return false; }});',
      'getter',
    ],
    [
      'if (global.skip) { return; } exports.__esModule = true;',
      'an early return',
    ],
    [
      'switch (global.skip) { case 1: try { f(); } catch { return; } } exports.__esModule = true;',
      'a nested early return',
    ],
  ])('rejects a marker that may not survive: %s (%s)', code => {
    expect(defines(code)).toBe(false);
  });

  test.each([
    [
      'Object.defineProperty(exports, "__esModule", {value: true}); function _interopRequireDefault(e) { return e && e.__esModule ? e : {default: e}; }',
      "Babel's interop helper",
    ],
    [
      'Object.defineProperty(exports, "__esModule", {value: true}); Object.keys(x).forEach(function (key) { if (key === "default" || key === "__esModule") return; });',
      "Babel's export *",
    ],
    [
      'Object.defineProperty(exports, "__esModule", {value: true}); function f() { const module = {}; module.exports = 1; }',
      'a local binding named module',
    ],
    [
      'exports.__esModule = true; function wrap(e) { return {__esModule: true, default: e}; }',
      'a truthy object key',
    ],
    [
      'exports.__esModule = true; function isESM({__esModule: e}) { return e; }',
      'a destructured read',
    ],
    [
      'if (global.x) { function f() { return 1; } } exports.__esModule = true;',
      'a return from a function',
    ],
  ])('accepts reads of the marker and local bindings: %s (%s)', code => {
    expect(defines(code)).toBe(true);
  });

  test('does not fire on an unrelated export', () => {
    expect(defines('exports.foo = 1;')).toBe(false);
  });

  test('does not fire on a marker nested inside a function', () => {
    // Not top-level, so out of scope for this check - which is precisely the
    // gap `canDefineESModuleInterop` exists to close.
    expect(
      defines('function r(e) {Object.defineProperty(e, "__esModule", {});}'),
    ).toBe(false);
  });
});

describe('definesESModuleInterop with a runtime marker helper', () => {
  const definesWithHelper = (code: string) =>
    definesESModuleInterop(ast(code), 'linkExports');

  test('detects a call that has the module system define the marker', () => {
    const code = 'linkExports(exports); exports.a = 1;';
    expect(definesWithHelper(code)).toBe(true);
    expect(defines(code)).toBe(false);
    expect(definesESModuleInterop(ast(code), 'importDefault')).toBe(false);
  });

  test('still detects a marker that the module defines itself', () => {
    expect(definesWithHelper('exports.__esModule = true;')).toBe(true);
  });

  test.each([
    ['linkExports(exports, 0);', 'another argument'],
    ['linkExports(0, exports);', 'a re-export'],
    ['linkExports(module.exports);', 'other exports'],
    ['function f() { linkExports(exports); }', 'a nested call'],
    ['linkExports(exports); module.exports = {};', 'replaced exports'],
    ['linkExports(exports); Object.freeze(exports);', 'frozen exports'],
    ['if (global.skip) { return; } linkExports(exports);', 'an early return'],
  ])('rejects %s (%s)', code => {
    expect(definesWithHelper(code)).toBe(false);
  });
});

describe('canDefineESModuleInterop', () => {
  describe('rules a module out', () => {
    test('the generated Relay artifact shape', () => {
      // Shape emitted by relay-compiler for a fragment, after the Flow types
      // (which are comments) are stripped and `__DEV__` is inlined: a single
      // module-scope binding
      // initialised from an IIFE returning an object literal, one static
      // property write, and a whole-object export.
      expect(
        canDefine(`
          'use strict';
          var node = (function(){
            var v0 = {"kind": "Literal", "name": "id", "value": 42};
            return {
              "argumentDefinitions": [v0],
              "kind": "Fragment",
              "metadata": null,
              "name": "SomeFragment",
              "selections": [v0],
              "type": "SomeType",
              "abstractKey": "__isSomeType"
            };
          })();
          if (true) {
            node.hash = "4e3995aa3aa0eb9886c4cfa56381b521";
          }
          module.exports = node;
        `),
      ).toBe(false);
    });

    test('a module with only static named exports', () => {
      expect(canDefine('exports.a = 1; exports.b = "two";')).toBe(false);
    });

    test('a module exporting an object literal directly', () => {
      expect(canDefine('module.exports = {a: 1, b: 2};')).toBe(false);
    });

    test('an empty module', () => {
      expect(canDefine("'use strict';")).toBe(false);
    });

    test('static writes via module.exports.<name>', () => {
      expect(canDefine('module.exports.a = 1;')).toBe(false);
    });
  });

  describe('bails out', () => {
    test.each([
      ['module.exports = new Proxy({}, {get: () => () => {}});', 'new'],
      ['module.exports = global.Shared;', 'free identifier'],
      ['module.exports = this;', 'this'],
      ['module.exports = JSON.parse(\'{"a": 1}\');', 'built-in'],
      [
        'var o = {}; ({}).constructor.defineProperty(o, "a", {}); module.exports = o;',
        'built-in via a literal',
      ],
      [
        'var o = {}; var k = "a"; [o[k]] = [true]; module.exports = o;',
        'computed destructuring target',
      ],
      ['module.exports = "x".match("(?<a>x)").groups;', 'regexp groups'],
      ['module.exports = /(?<a>x)/.exec("x");', 'named group'],
      ['module.exports = class {};', 'class'],
      [
        'function f() { return arguments; } module.exports = f(1);',
        'arguments',
      ],
      [
        'var e = {}; e.init = function (O, k) { O.defineProperty(e, k, {value: true}); }; module.exports = e;',
        'a function a caller can pass values into',
      ],
      [
        'var e = {}; e.init = (function f(O, k) { if (O) O.defineProperty(e, k, {value: true}); return f; })(); module.exports = e;',
        'an immediately invoked function that returns itself',
      ],
      [
        'var e = {}; onload = function () {}; module.exports = e;',
        'a write to a global',
      ],
      [
        'var re = /x/; re.compile("(?<a>x)"); module.exports = re;',
        'a regular expression',
      ],
      [
        'var e = {}; ({}).__lookupSetter__("__proto__").call(e, {}); module.exports = e;',
        '__lookupSetter__',
      ],
      ['function* g() { yield; } module.exports = g;', 'a generator'],
    ])('on a module that can reach outside itself: %s (%s)', code => {
      expect(canDefine(code)).toBe(true);
    });

    test('allows locally bound identifiers and IIFEs', () => {
      expect(
        canDefine(
          'var a = (function (x) { var y = [x]; return y[0]; })(1); module.exports = {a};',
        ),
      ).toBe(false);
    });

    test('when the marker is present at the top level', () => {
      expect(canDefine('exports.__esModule = true;')).toBe(true);
    });

    test('when the token appears anywhere at all, however nested', () => {
      expect(
        canDefine(
          'function r(e) {Object.defineProperty(e, "__esModule", {value: 1});}',
        ),
      ).toBe(true);
    });

    test('when the token appears only as an object key', () => {
      expect(
        canDefine('module.exports = {__esModule: true, default: 1};'),
      ).toBe(true);
    });

    test('on the webpack UMD bundle shape', () => {
      // The marker is installed by a helper on a dynamically passed object and
      // the exported value is opaque - invisible to a top-level scan, and
      // reachable with zero dependencies. This is the real-world case that
      // motivates the check (e.g. vendored `*.min.js` bundles).
      expect(
        canDefine(`
          !function(e, t) {
            "object" == typeof exports && "object" == typeof module
              ? module.exports = t()
              : e.math = t();
          }(this, function() {
            function i(e) { var t = {exports: {}}; return t.exports; }
            i.r = function(e) {
              Object.defineProperty(e, "__esModule", {value: !0});
            };
            return i(0);
          });
        `),
      ).toBe(true);
    });

    test('when exports is passed to a function', () => {
      expect(canDefine('makeItESM(exports);')).toBe(true);
    });

    test('when exports is aliased to a local', () => {
      expect(canDefine('var e = exports; e.foo = 1;')).toBe(true);
    });

    test('when a property is written under a computed key', () => {
      expect(canDefine("exports['__' + 'esModule'] = true;")).toBe(true);
    });

    test('when an object literal uses a computed key', () => {
      expect(canDefine("module.exports = {['__' + 'esModule']: true};")).toBe(
        true,
      );
    });

    test('when the exported object spreads another value', () => {
      expect(canDefine('module.exports = {...someOtherModule};')).toBe(true);
    });

    test('on Object.assign into exports', () => {
      expect(canDefine('Object.assign(exports, someOtherModule);')).toBe(true);
    });

    test('on Object.defineProperties', () => {
      expect(canDefine('Object.defineProperties(exports, descriptors);')).toBe(
        true,
      );
    });

    test('when module is read for something other than exports', () => {
      expect(canDefine('module.hot.accept();')).toBe(true);
    });

    test('when the exports object is returned from the module scope', () => {
      expect(canDefine('someRegistry.register(module.exports);')).toBe(true);
    });
  });
});

describe('reassignsModuleExports', () => {
  test.each([
    ['module.exports = {};'],
    ['function f() { return (module.exports = f), f; }'],
    ['module.exports = f, module.exports.__esModule = true;'],
  ])('detects %s', code => {
    expect(reassignsModuleExports(ast(code))).toBe(true);
  });

  test.each([
    ['exports.a = 1;'],
    ['module.exports.a = 1;'],
    ["Object.defineProperty(module.exports, '__esModule', {value: true});"],
    ['const current = module.exports;'],
  ])('ignores %s', code => {
    expect(reassignsModuleExports(ast(code))).toBe(false);
  });
});
