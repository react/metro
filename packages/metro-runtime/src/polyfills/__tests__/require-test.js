/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

const {transformSync} = require('@babel/core');
const fs = require('node:fs');
const v8 = require('node:v8');
const vm = require('node:vm');

function createModule(
  moduleSystem,
  moduleId,
  verboseName,
  factory,
  dependencyMap = [],
  globalPrefix = '',
) {
  moduleSystem[globalPrefix + '__d'](
    factory,
    moduleId,
    dependencyMap,
    verboseName,
  );
}

const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

describe('require', () => {
  const moduleSystemCode = (() => {
    const rawCode = fs.readFileSync(require.resolve('../require'), 'utf8');
    return transformSync(rawCode, {
      ast: false,
      babelrc: false,
      cwd: '/',
      filename: 'test.js',
      presets: [require.resolve('@react-native/babel-preset')],
      retainLines: true,
      sourceMaps: 'inline',
      sourceType: 'module',
    }).code;
  })();

  // eslint-disable-next-line no-new-func
  const createModuleSystem = new Function(
    'global',
    '__DEV__',
    '__METRO_GLOBAL_PREFIX__',
    moduleSystemCode,
  );

  function createReactRefreshMock(moduleSystem) {
    const familiesByID = new Map();
    const familiesByType = new Map();
    const Refresh = {
      register(id, type) {
        if (familiesByType.has(type)) {
          return;
        }
        let family = familiesByID.get(id);
        if (!family) {
          family = {id};
          familiesByID.set(id, family);
        }
        familiesByType.set(type, family);
      },
      // A simplified version of the logic in react-refresh/runtime.
      isLikelyComponentType(type) {
        return typeof type === 'function' && /^[A-Z]/.test(type.name);
      },
      getFamilyByType(type) {
        return familiesByType.get(type);
      },
      performReactRefresh: jest.fn(),
      performFullRefresh: jest.fn(),
    };
    moduleSystem.__r.Refresh = Refresh;
    return Refresh;
  }

  let moduleSystem;

  beforeEach(() => {
    moduleSystem = {};
    consoleWarnSpy.mockClear();
  });

  test('does not need any babel helper logic', () => {
    // The react native preset uses @babel/transform-runtime so helpers will be
    // imported from @babel/runtime.
    expect(moduleSystemCode.includes('@babel/runtime')).toBe(false);
  });

  test('works with plain bundles', () => {
    createModuleSystem(moduleSystem, false, '');
    expect(moduleSystem.__r).not.toBeUndefined();
    expect(moduleSystem.__d).not.toBeUndefined();

    const mockExports = {foo: 'bar'};
    const mockFactory = jest
      .fn()
      .mockImplementation(
        (
          global,
          require,
          importDefault,
          importAll,
          moduleObject,
          exports,
          dependencyMap,
        ) => {
          moduleObject.exports = mockExports;
        },
      );

    moduleSystem.__d(mockFactory, 1, [2, 3]);
    expect(mockFactory).not.toBeCalled();

    const m = moduleSystem.__r(1);
    expect(mockFactory.mock.calls.length).toBe(1);
    expect(mockFactory.mock.calls[0][0]).toBe(moduleSystem);
    expect(m).toBe(mockExports);
    expect(mockFactory.mock.calls[0][6]).toEqual([2, 3]);
  });

  test.each([['__r'], ['__d'], ['__c'], ['__registerSegment'], ['__accept']])(
    'properly prefixes %s with global prefix',
    property => {
      const prefix = '__metro';

      createModuleSystem(moduleSystem, true, prefix);

      expect(moduleSystem[property]).toBeUndefined();
      expect(moduleSystem[`${prefix}${property}`]).not.toBeUndefined();
    },
  );

  test('works with Random Access Modules (RAM) bundles', () => {
    const mockExports = {foo: 'bar'};
    const mockFactory = jest
      .fn()
      .mockImplementation(
        (
          global,
          require,
          importDefault,
          importAll,
          moduleObject,
          exports,
          dependencyMap,
        ) => {
          moduleObject.exports = mockExports;
        },
      );

    moduleSystem.nativeRequire = jest
      .fn()
      .mockImplementation((localId, bundleId) => {
        // eslint-disable-next-line no-bitwise
        moduleSystem.__d(mockFactory, (bundleId << 16) + localId, [2, 3]);
      });
    createModuleSystem(moduleSystem, false, '');
    expect(moduleSystem.__r).not.toBeUndefined();
    expect(moduleSystem.__d).not.toBeUndefined();

    expect(moduleSystem.nativeRequire).not.toBeCalled();
    expect(mockFactory).not.toBeCalled();

    const CASES = [
      [1, 1, 0],
      [42, 42, 0],
      [196650, 42, 3],
    ];

    CASES.forEach(([moduleId, localId, bundleId]) => {
      moduleSystem.nativeRequire.mockClear();
      mockFactory.mockClear();

      const m = moduleSystem.__r(moduleId);

      expect(moduleSystem.nativeRequire.mock.calls.length).toBe(1);
      expect(moduleSystem.nativeRequire).toBeCalledWith(localId, bundleId);

      expect(mockFactory.mock.calls.length).toBe(1);
      expect(mockFactory.mock.calls[0][0]).toBe(moduleSystem);
      expect(m).toBe(mockExports);
      expect(mockFactory.mock.calls[0][6]).toEqual([2, 3]);
    });
  });

  test('works with segmented bundles', () => {
    const createSegmentDefiner = modules => {
      return jest.fn(function (moduleId) {
        const mockModule = modules.find(m => m.moduleId === moduleId);
        moduleSystem.__d(mockModule.factory, mockModule.moduleId, []);
      });
    };

    const createMockSegment = (segmentId, modules) => {
      modules.forEach((mockModule, localId) => {
        mockModule.factory = jest.fn(
          (
            global,
            require,
            importDefault,
            importAll,
            moduleObject,
            exports,
            dependencyMap,
          ) => {
            moduleObject.exports = mockModule.exports;
          },
        );
        // eslint-disable-next-line no-bitwise
        mockModule.moduleId = (segmentId << 16) + localId;
      });
      return {modules, definer: createSegmentDefiner(modules)};
    };

    const seg = {
      0: createMockSegment(0, [
        {
          exports: {
            name: 'A',
          },
        },
        {
          exports: {
            name: 'B',
          },
        },
      ]),
      1: createMockSegment(1, [
        {
          exports: {
            name: 'C',
          },
        },
        {
          exports: {
            name: 'D',
          },
        },
      ]),
      2: createMockSegment(2, [
        {
          exports: {
            name: 'E',
          },
        },
        {
          exports: {
            name: 'F',
          },
        },
      ]),
    };

    createModuleSystem(moduleSystem, false, '');

    const {__r, __registerSegment} = moduleSystem;

    __registerSegment(
      0,
      seg[0].definer,
      // No module IDs for main segment
    );
    __registerSegment(
      1,
      seg[1].definer,
      seg[1].modules.map(({moduleId}) => moduleId),
    );
    __registerSegment(
      2,
      seg[2].definer,
      seg[2].modules.map(({moduleId}) => moduleId),
    );

    expect(seg[0].definer).not.toBeCalled();
    expect(seg[0].modules[0].factory).not.toBeCalled();
    expect(__r(seg[0].modules[0].moduleId)).toBe(seg[0].modules[0].exports);
    expect(__r(seg[0].modules[0].moduleId)).toBe(seg[0].modules[0].exports);
    expect(seg[0].modules[1].factory).not.toBeCalled();
    expect(__r(seg[0].modules[1].moduleId)).toBe(seg[0].modules[1].exports);
    expect(__r(seg[0].modules[1].moduleId)).toBe(seg[0].modules[1].exports);

    expect(seg[1].definer).not.toBeCalled();
    expect(seg[1].modules[0].factory).not.toBeCalled();
    expect(__r(seg[1].modules[0].moduleId)).toBe(seg[1].modules[0].exports);
    expect(__r(seg[1].modules[0].moduleId)).toBe(seg[1].modules[0].exports);
    expect(seg[1].modules[1].factory).not.toBeCalled();
    expect(__r(seg[1].modules[1].moduleId)).toBe(seg[1].modules[1].exports);
    expect(__r(seg[1].modules[1].moduleId)).toBe(seg[1].modules[1].exports);

    expect(seg[2].definer).not.toBeCalled();
    expect(seg[2].modules[0].factory).not.toBeCalled();
    expect(__r(seg[2].modules[0].moduleId)).toBe(seg[2].modules[0].exports);
    expect(__r(seg[2].modules[0].moduleId)).toBe(seg[2].modules[0].exports);
    expect(seg[2].modules[1].factory).not.toBeCalled();
    expect(__r(seg[2].modules[1].moduleId)).toBe(seg[2].modules[1].exports);
    expect(__r(seg[2].modules[1].moduleId)).toBe(seg[2].modules[1].exports);

    expect(seg[0].definer).toBeCalledTimes(2);
    expect(seg[1].definer).toBeCalledTimes(2);
    expect(seg[2].definer).toBeCalledTimes(2);
    expect(seg[0].modules[0].factory).toBeCalledTimes(1);
    expect(seg[0].modules[1].factory).toBeCalledTimes(1);
    expect(seg[1].modules[0].factory).toBeCalledTimes(1);
    expect(seg[1].modules[1].factory).toBeCalledTimes(1);
    expect(seg[2].modules[0].factory).toBeCalledTimes(1);
    expect(seg[2].modules[1].factory).toBeCalledTimes(1);

    // eslint-disable-next-line no-bitwise
    const NONEXISTENT_MODULE_ID = 50 << (16 + 5);
    expect(() => __r(NONEXISTENT_MODULE_ID)).toThrow();
  });

  describe('functionality tests', () => {
    test('module.exports === exports', done => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'index.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(module.exports).toBe(exports);
          done();
        },
      );

      moduleSystem.__r(0);
    });

    test('exports values correctly via the module.exports variable', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'index.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = 'foo';
        },
      );

      expect(moduleSystem.__r(0)).toEqual('foo');
    });

    test('exports values correctly via the exports variable', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'index.js',
        (global, require, importDefault, importAll, module, exports) => {
          exports.foo = 'foo';
        },
      );

      expect(moduleSystem.__r(0)).toEqual({foo: 'foo'});
    });

    test('exports an empty object by default', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'index.js',
        (global, require, importDefault, importAll, module, exports) => {
          // do nothing
        },
      );

      expect(moduleSystem.__r(0)).toEqual({});
    });

    test('has the same reference to exports and module.exports', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'index.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports.a = 'test';
          exports.b = 'test2';
        },
      );

      expect(moduleSystem.__r(0)).toEqual({a: 'test', b: 'test2'});
    });

    test('exposes the verboseName in dev mode', done => {
      createModuleSystem(moduleSystem, true, '');

      createModule(moduleSystem, 0, 'index.js', (global, require) => {
        expect(require.getModules().get(0).verboseName).toEqual('index.js');
        done();
      });

      moduleSystem.__r(0);
    });

    test('exposes module.id as moduleId on the module in dev mode', () => {
      createModuleSystem(moduleSystem, true, '');

      createModule(
        moduleSystem,
        1254,
        'index.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = module.id;
        },
      );

      expect(moduleSystem.__r(1254)).toEqual(1254);
    });

    test('exposes module.id as moduleId on the module in prod mode', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        1337,
        'index.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = module.id;
        },
      );

      expect(moduleSystem.__r(1337)).toEqual(1337);
    });

    test('handles requires/exports correctly', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = require(1).bar;
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = {
            bar: 'barExported',
          };
        },
      );

      expect(moduleSystem.__r(0)).toEqual('barExported');
    });

    test('only evaluates a module once', () => {
      createModuleSystem(moduleSystem, false, '');

      const fn = jest.fn();

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          fn();

          module.exports = 'my value';
        },
      );

      expect(moduleSystem.__r(0)).toEqual('my value');
      expect(moduleSystem.__r(0)).toEqual('my value');

      expect(fn.mock.calls.length).toBe(1);
    });

    test('throws when using require.context directly', () => {
      createModuleSystem(moduleSystem, false, '');
      expect(() => moduleSystem.__r.context('foobar')).toThrow(
        'The experimental Metro feature `require.context` is not enabled in your project.',
      );
    });

    test('throws an error when trying to require an unknown module', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          require(99);
        },
      );

      expect(() => moduleSystem.__r(0)).toThrow(
        'Requiring unknown module "99"',
      );
    });

    test('throws "module not found" when trying to require an unresolvable optional dependency', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          require(null);
        },
      );

      expect(() => moduleSystem.__r(0)).toThrow('Cannot find module');
    });

    test('throws "module not found" with name when trying to require an unresolvable optional dependency', () => {
      createModuleSystem(moduleSystem, true, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          require(null, './not-exists');
        },
      );

      expect(() => moduleSystem.__r(0)).toThrow(
        "Cannot find module './not-exists'",
      );
    });

    test('throws an error when a module throws an error', () => {
      createModuleSystem(moduleSystem, false, '');

      const error = new Error('foo!');
      const factory = jest.fn(
        (global, require, importDefault, importAll, module) => {
          throw error;
        },
      );
      createModule(moduleSystem, 0, 'foo.js', factory);

      // First time it throws the original error.
      expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);

      // Afterwards it throws the exact same error.
      expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);

      // The module is not reevaluated.
      expect(factory).toHaveBeenCalledTimes(1);
    });

    test('can make use of the dependencyMap correctly', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (
          global,
          require,
          importDefault,
          importAll,
          module,
          exports,
          dependencyMap,
        ) => {
          module.exports = require(dependencyMap[0]);
        },
        [33],
      );
      createModule(
        moduleSystem,
        33,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = 'module 33';
        },
      );

      expect(moduleSystem.__r(0)).toEqual('module 33');
    });

    test('allows to require verboseNames in dev mode', () => {
      createModuleSystem(moduleSystem, true, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = 'Hi!';
        },
      );

      expect(moduleSystem.__r('foo.js')).toEqual('Hi!');
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        'Requiring module "foo.js" by name is only supported for debugging purposes and will BREAK IN PRODUCTION!',
      );
    });

    test('throws an error when requiring an incorrect verboseNames in dev mode', () => {
      createModuleSystem(moduleSystem, true, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = 'Hi!';
        },
      );

      expect(() => moduleSystem.__r('wrong.js')).toThrow(
        'Unknown named module: "wrong.js"',
      );
    });
  });

  describe('clearing require cache', () => {
    test('exposes a method', () => {
      let requireOld;
      let requireNew;

      const factory = jest.fn(
        (global, require, importDefault, importAll, module) => {
          module.exports.name = 'foo';
        },
      );

      function defineModule0() {
        createModule(moduleSystem, 0, 'foo.js', factory);
      }

      createModuleSystem(moduleSystem, false, '');

      // The clearing function exists.
      expect(moduleSystem.__c).toBeInstanceOf(Function);

      // Resetting the cache will make the module disappear.
      defineModule0();
      expect(() => moduleSystem.__r(0)).not.toThrow();
      moduleSystem.__c();
      expect(() => moduleSystem.__r(0)).toThrow();

      // Not resetting the cache, the same require twice returns the same instance.
      defineModule0();
      requireOld = moduleSystem.__r(0);
      requireNew = moduleSystem.__r(0);
      expect(requireOld).toBe(requireNew);

      // Resetting the cache, the same require twice will return a new instance.
      factory.mockClear();

      moduleSystem.__c();
      defineModule0();
      requireOld = moduleSystem.__r(0);

      moduleSystem.__c();
      defineModule0();
      requireNew = moduleSystem.__r(0);

      expect(requireOld).not.toBe(requireNew);
      expect(factory).toHaveBeenCalledTimes(2);

      // But they are equal in structure, because the same code was executed.
      expect(requireOld).toEqual(requireNew);
    });
  });

  describe('cyclic dependencies', () => {
    test('logs a warning when there is a cyclic dependency in dev mode', () => {
      createModuleSystem(moduleSystem, true, '');

      createModule(moduleSystem, 0, 'foo.js', (global, require) => {
        require(1);
      });

      createModule(moduleSystem, 1, 'bar.js', (global, require) => {
        require(2);
      });

      createModule(moduleSystem, 2, 'baz.js', (global, require) => {
        require(0);
      });

      const warn = console.warn;
      console.warn = jest.fn();

      moduleSystem.__r(0);
      expect(console.warn).toHaveBeenCalledWith(
        [
          'Require cycle: foo.js -> bar.js -> baz.js -> foo.js',
          '',
          'Require cycles are allowed, but can result in uninitialized values. Consider refactoring to remove the need for a cycle.',
        ].join('\n'),
      );

      console.warn = warn;
    });

    test('does not log warning for cyclic dependency in ignore list', () => {
      moduleSystem.__customPrefix__requireCycleIgnorePatterns = [/foo/];
      createModuleSystem(moduleSystem, true, '__customPrefix');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require) => {
          require(1);
        },
        [],
        '__customPrefix',
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require) => {
          require(2);
        },
        [],
        '__customPrefix',
      );

      createModule(
        moduleSystem,
        2,
        'baz.js',
        (global, require) => {
          require(0);
        },
        [],
        '__customPrefix',
      );

      const warn = console.warn;
      console.warn = jest.fn();

      moduleSystem.__customPrefix__r(0);
      expect(console.warn).toHaveBeenCalledTimes(0);
      console.warn = warn;
    });

    test('sets the exports value to their current value', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = require(1).bar();
        },
      );

      createModule(
        moduleSystem,
        1,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports.bar = function () {
            return require(0);
          };
        },
      );

      expect(moduleSystem.__r(0)).toEqual({});
    });

    test('handles well requires on previously defined exports', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports.foo = 'foo';
          module.exports.bar = require(1).bar();
          module.exports.baz = 'baz';
        },
      );

      createModule(
        moduleSystem,
        1,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports.bar = function () {
            expect(require(0).baz).not.toBeDefined();
            return require(0).foo + '-cyclic';
          };
        },
      );

      expect(moduleSystem.__r(0)).toEqual({
        bar: 'foo-cyclic',
        baz: 'baz',
        foo: 'foo',
      });
    });

    test('handles well requires when redefining module.exports', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = {
            foo: 'foo',
          };
          module.exports.bar = require(1).bar();
        },
      );

      createModule(
        moduleSystem,
        1,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports.bar = function () {
            return require(0).foo + '-cyclic';
          };
        },
      );

      expect(moduleSystem.__r(0)).toEqual({foo: 'foo', bar: 'foo-cyclic'});
    });

    test.each([[true], [false]])(
      'does not cache default and namespace imports until the module has loaded (dev: %s)',
      dev => {
        createModuleSystem(moduleSystem, dev, '');
        const seen = [];

        createModule(
          moduleSystem,
          0,
          'foo.js',
          (global, require, importDefault, importAll, module) => {
            const readFoo = require(1);
            module.exports = 'foo';
            readFoo();
          },
        );

        createModule(
          moduleSystem,
          1,
          'bar.js',
          (global, require, importDefault, importAll, module) => {
            module.exports = () => {
              seen.push([importDefault(0), importAll(0).default]);
            };
            module.exports();
          },
        );

        moduleSystem.__r(0);

        const {importDefault, importAll} = moduleSystem.__r;
        expect(seen).toEqual([
          [{}, {}],
          ['foo', 'foo'],
        ]);
        expect(importDefault(0)).toBe('foo');
        expect(importAll(0).default).toBe('foo');
        expect(importAll(0)).toBe(importAll(0));
      },
    );

    test.each([[true], [false]])(
      'does not cache a missing default export of an ES6 module (dev: %s)',
      dev => {
        createModuleSystem(moduleSystem, dev, '');

        createModule(
          moduleSystem,
          0,
          'foo.js',
          (global, require, importDefault, importAll, module, exports) => {
            exports.__esModule = true;
            require(1);
            exports.default = 'foo';
          },
        );

        createModule(
          moduleSystem,
          1,
          'bar.js',
          (global, require, importDefault) => {
            expect(importDefault(0)).toBe(undefined);
          },
        );

        expect.assertions(2);
        moduleSystem.__r(0);
        expect(moduleSystem.__r.importDefault(0)).toBe('foo');
      },
    );
  });

  describe('ES6 module support with Babel interoperability', () => {
    test('supports default imports from ES6 modules', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(importDefault(1)).toEqual({bar: 'bar'});
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          exports.__esModule = true;
          exports.default = {bar: 'bar'};
        },
      );

      expect.assertions(1);
      moduleSystem.__r(0);
    });

    test('supports default imports from non-ES6 modules', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(importDefault(1)).toEqual({bar: 'bar'});
          expect(importDefault(2)).toBe(null);
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = {bar: 'bar'};
        },
      );

      createModule(
        moduleSystem,
        2,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = null;
        },
      );

      expect.assertions(2);
      moduleSystem.__r(0);
    });

    test('supports named imports', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(require(1).bar).toBe('potato');
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports.bar = 'potato';
        },
      );

      expect.assertions(1);
      moduleSystem.__r(0);
    });

    test('supports wildcard imports from ES6 modules', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(importAll(1)).toMatchObject({default: 'bar', baz: 'baz'});
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          exports.__esModule = true;
          exports.default = 'bar';
          exports.baz = 'baz';
        },
      );

      expect.assertions(1);
      moduleSystem.__r(0);
    });

    test('supports wildcard imports from non-ES6 modules', () => {
      createModuleSystem(moduleSystem, false, '');

      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(importAll(1).default).toBeInstanceOf(Function);
          expect(importAll(1).default).toBe(importDefault(1));
          expect(importAll(1).bar).toBe('bar');
        },
      );

      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = function bar() {};
          module.exports.bar = 'bar';
        },
      );

      expect.assertions(3);
      moduleSystem.__r(0);
    });
  });

  describe.each([false, true])('guarded importAll (dev: %s)', dev => {
    let reportFatalError;

    beforeEach(() => {
      createModuleSystem(moduleSystem, dev, '');
      reportFatalError = jest.fn();
      moduleSystem.ErrorUtils = {reportFatalError};
    });

    test('throws for an undefined module, and succeeds once it is defined', () => {
      const unrelatedDefiner = jest.fn();
      moduleSystem.__registerSegment(1, unrelatedDefiner, [99]);

      expect(() => moduleSystem.__r.importAll(42)).toThrow(
        'Requiring unknown module "42".',
      );
      expect(reportFatalError).not.toHaveBeenCalled();
      expect(unrelatedDefiner).not.toHaveBeenCalled();

      createModule(
        moduleSystem,
        42,
        'foo.js',
        (global, require, importDefault, importAll, module) => {
          module.exports = 1;
        },
      );
      expect(moduleSystem.__r.importAll(42)).toEqual({default: 1});
      expect(reportFatalError).not.toHaveBeenCalled();
    });

    test('throws for an unresolved optional dependency', () => {
      expect(() => moduleSystem.__r.importAll(null)).toThrow(
        'Cannot find module',
      );
      expect(reportFatalError).not.toHaveBeenCalled();
    });

    test.each([
      ['the main segment', 0, undefined],
      ['a split segment', 1, [42]],
    ])('loads a module from %s', (_, segmentId, moduleIds) => {
      const definer = jest.fn(moduleId =>
        createModule(
          moduleSystem,
          moduleId,
          'foo.js',
          (global, require, importDefault, importAll, module) => {
            module.exports = 1;
          },
        ),
      );
      moduleSystem.__registerSegment(segmentId, definer, moduleIds);

      expect(moduleSystem.__r.importAll(42)).toEqual({default: 1});
      expect(definer).toHaveBeenCalledTimes(1);
      expect(reportFatalError).not.toHaveBeenCalled();
    });

    test('loads a module from nativeRequire', () => {
      moduleSystem.nativeRequire = jest.fn(localId =>
        createModule(
          moduleSystem,
          localId,
          'foo.js',
          (global, require, importDefault, importAll, module) => {
            module.exports = 1;
          },
        ),
      );

      expect(moduleSystem.__r.importAll(42)).toEqual({default: 1});
      expect(moduleSystem.nativeRequire).toHaveBeenCalledTimes(1);
      expect(reportFatalError).not.toHaveBeenCalled();
    });

    test.each([['factory'], ['segment definer']])(
      'reports an error thrown by a %s once',
      source => {
        const error = new Error('load failed');
        const throwError = () => {
          throw error;
        };
        reportFatalError.mockImplementation(e => {
          throw e;
        });
        if (source === 'factory') {
          createModule(moduleSystem, 42, 'foo.js', throwError);
        } else {
          moduleSystem.__registerSegment(1, throwError, [42]);
        }

        expect(() => moduleSystem.__r.importAll(42)).toThrow(error);
        expect(reportFatalError.mock.calls).toEqual([[error]]);
      },
    );

    test('reports an undefined dependency of a defined module once', () => {
      createModule(
        moduleSystem,
        42,
        'foo.js',
        (global, require, importDefault, importAll) => {
          importAll(99);
        },
      );

      moduleSystem.__r.importAll(42);
      expect(reportFatalError).toHaveBeenCalledTimes(1);
      expect(reportFatalError.mock.calls[0][0].message).toContain(
        'Requiring unknown module "99".',
      );
    });
  });

  describe('packModuleId and unpackModuleId', () => {
    test('packModuleId and unpackModuleId are inverse operations', () => {
      createModuleSystem(moduleSystem, false, '');

      const resultSet = new Set();
      // eslint-disable-next-line no-bitwise
      for (const id of [0, 1, (1 << 16) - 1, 1 << 16, (1 << 16) + 1]) {
        const result = moduleSystem.__r.unpackModuleId(id);
        expect(resultSet.has(result)).not.toBe(true);
        resultSet.add(result);
        expect(moduleSystem.__r.packModuleId(result)).toBe(id);
      }
    });
  });

  describe('several module systems in one realm', () => {
    // Evaluates a prelude and the module system as a bundle does, so that
    // `__METRO_GLOBAL_PREFIX__` is a global that each bundle reassigns, as
    // Module Federation's host and remote bundles do.
    function evaluateBundleRuntime(context, globalPrefix) {
      vm.runInContext(
        `var __METRO_GLOBAL_PREFIX__ = ${JSON.stringify(globalPrefix)};`,
        context,
      );
      vm.runInContext(
        `(function (global, __DEV__) {\n${moduleSystemCode}\n})(globalThis, true);`,
        context,
      );
    }

    test('keeps the globals of each module system separate', () => {
      const context = vm.createContext({console});
      evaluateBundleRuntime(context, 'host');
      evaluateBundleRuntime(context, 'remote');

      createModule(
        context,
        0,
        'host.js',
        (g, r, i, a, module) => {
          module.exports = 'host';
        },
        [],
        'host',
      );
      createModule(
        context,
        0,
        'remote.js',
        (g, r, i, a, module) => {
          module.exports = 'remote';
        },
        [],
        'remote',
      );

      expect(context.host__r(0)).toBe('host');
      expect(context.remote__r(0)).toBe('remote');
      for (const name of ['__r', '__d', '__c', '__registerSegment']) {
        expect(context[`host${name}`]).not.toBe(context[`remote${name}`]);
      }
    });

    test('applies a hot update to the module system that defines the module', () => {
      const context = vm.createContext({console});
      const versionedFactory = version => (g, r, i, a, module) => {
        module.exports = version;
        module.hot.accept();
      };
      evaluateBundleRuntime(context, 'host');
      createModule(
        context,
        0,
        'host.js',
        versionedFactory('HostV1'),
        [],
        'host',
      );
      expect(context.host__r(0)).toBe('HostV1');

      // A remote's prelude reassigns `__METRO_GLOBAL_PREFIX__`, and its module
      // system defines a module with the same ID.
      evaluateBundleRuntime(context, 'remote');
      createModule(
        context,
        0,
        'remote.js',
        versionedFactory('RemoteV1'),
        [],
        'remote',
      );
      expect(context.remote__r(0)).toBe('RemoteV1');

      // An HMR update for the host redefines its module with inverse
      // dependencies.
      context.host__d(versionedFactory('HostV2'), 0, [], 'host.js', {0: []});

      expect(context.host__r(0)).toBe('HostV2');
      expect(context.remote__r(0)).toBe('RemoteV1');
    });
  });

  describe('hot reloading', () => {
    test('is disabled in production', () => {
      createModuleSystem(moduleSystem, false, '');
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          expect(module.hot).toBe(undefined);
        },
      );
      expect.assertions(1);
      moduleSystem.__r(0);
    });

    // This tests the legacy module.hot.accept API.
    // We don't use it for Fast Refresh but there might be external consumers.
    test('propagates a hot update to closest accepted module for legacy API', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
          // This module accepts itself:
          module.hot.accept();
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1']);
      log = [];
    });

    // This tests the legacy module.hot.accept API.
    // We don't use it for Fast Refresh but there might be external consumers.
    test('runs custom accept and dispose handlers for the legacy API', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.hot.accept(() => {
            log.push('accept V1');
          });
          module.hot.dispose(() => {
            log.push('dispose V1');
          });
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual([]);
      log = [];

      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          module.hot.accept(() => {
            log.push('accept V2');
          });
          module.hot.dispose(() => {
            log.push('dispose V2');
          });
        },
        [],
        {0: []},
        undefined,
      );

      // TODO: this is existing behavior but it deviates from webpack.
      // In webpack, the "accept" callback only fires on errors in module init.
      // This is because otherwise you might as well put your code directly
      // into the module initialization path.
      // We might want to either align with webpack or intentionally deviate
      // but for now let's test the existing behavior.
      expect(log).toEqual(['dispose V1', 'accept V2']);
      log = [];
    });

    test('re-runs accepted modules', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          // This module exports a component:
          module.exports = function Bar() {};
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      log = [];

      // We only edited Bar, and it accepted.
      // So we expect it to re-run alone.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2']);
      log = [];

      // We only edited Bar, and it accepted.
      // So we expect it to re-run alone.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('propagates a hot update to closest accepted module', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
          // Exporting a component marks it as auto-accepting.
          module.exports = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1']);
      log = [];

      // We edited Bar so that it accepts itself.
      // We still re-run Foo because the exports of Bar changed.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          // Exporting a component marks it as auto-accepting.
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1']);
      log = [];

      // Further edits to Bar don't re-run Foo.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV4');
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV4']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('propagates hot update to all inverse dependencies', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);

      // This is the module graph:
      //        MiddleA*
      //     /            \
      // Root* - MiddleB*  - Leaf
      //     \
      //        MiddleC
      //
      // * - accepts update
      //
      // We expect that editing Leaf will propagate to
      // MiddleA and MiddleB both of which can handle updates.

      createModule(
        moduleSystem,
        0,
        'root.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init RootV1');
          require(1);
          require(2);
          require(3);
          module.exports = function Root() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'middleA.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleAV1');
          require(4); // Import leaf
          module.exports = function MiddleA() {};
        },
      );
      createModule(
        moduleSystem,
        2,
        'middleB.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleBV1');
          require(4); // Import leaf
          module.exports = function MiddleB() {};
        },
      );
      createModule(
        moduleSystem,
        3,
        'middleC.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleCV1');
          // This one doesn't import leaf and also
          // doesn't export a component (so it doesn't accept updates).
          module.exports = {};
        },
      );
      createModule(
        moduleSystem,
        4,
        'leaf.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init LeafV1');
          // Doesn't accept its own updates; they will propagate.
          module.exports = {};
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual([
        'init RootV1',
        'init MiddleAV1',
        'init LeafV1',
        'init MiddleBV1',
        'init MiddleCV1',
      ]);
      log = [];

      // We edited Leaf, but it doesn't accept.
      // So we expect it to re-run together with MiddleA and MiddleB which do.
      moduleSystem.__accept(
        4,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init LeafV2');
          module.exports = {};
        },
        [],
        // Inverse dependency map.
        {
          4: [2, 1],
          3: [0],
          2: [0],
          1: [0],
          0: [],
        },
        undefined,
      );
      expect(log).toEqual(['init LeafV2', 'init MiddleAV1', 'init MiddleBV1']);
      log = [];

      // Let's try the same one more time.
      moduleSystem.__accept(
        4,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init LeafV2');
          module.exports = {};
        },
        [],
        // Inverse dependency map.
        {
          4: [2, 1],
          3: [0],
          2: [0],
          1: [0],
          0: [],
        },
        undefined,
      );
      expect(log).toEqual(['init LeafV2', 'init MiddleAV1', 'init MiddleBV1']);
      log = [];

      // Now edit MiddleB. It should accept and re-run alone.
      moduleSystem.__accept(
        2,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleBV2');
          require(4);
          module.exports = function MiddleB() {};
        },
        [],
        // Inverse dependency map.
        {
          4: [2, 1],
          3: [0],
          2: [0],
          1: [0],
          0: [],
        },
        undefined,
      );
      expect(log).toEqual(['init MiddleBV2']);
      log = [];

      // Finally, edit MiddleC. It didn't accept so it should bubble to Root.
      moduleSystem.__accept(
        3,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleCV2');
          module.exports = {};
        },
        [],
        // Inverse dependency map.
        {
          4: [2, 1],
          3: [0],
          2: [0],
          1: [0],
          0: [],
        },
        undefined,
      );
      expect(log).toEqual(['init MiddleCV2', 'init RootV1']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('runs dependencies before dependents', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);

      // This is the module graph:
      //        MiddleA* ----
      //     /      |         \
      // Root    MiddleB ----- Leaf
      //
      // * - refresh boundary (exports a component)
      //
      // We expect that editing Leaf will propagate to
      // MiddleA which is a Refresh Boundary.
      //
      // However, it's essential that code for MiddleB executes *before* MiddleA on updates.

      createModule(
        moduleSystem,
        0,
        'root.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init RootV1');
          require(1);
          module.exports = function Root() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'middleA.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleAV1');
          const L = require(3);
          const MB = require(2);
          module.exports = function MiddleA() {
            return L * MB;
          };
        },
      );
      createModule(
        moduleSystem,
        2,
        'middleB.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init MiddleBV1');
          const L = require(3); // Import leaf
          module.exports = L;
        },
      );
      createModule(
        moduleSystem,
        3,
        'leaf.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init LeafV1');
          // Doesn't accept its own updates; they will propagate.
          module.exports = 2;
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual([
        'init RootV1',
        'init MiddleAV1',
        'init LeafV1',
        'init MiddleBV1',
      ]);
      log = [];

      // We edited Leaf, but it doesn't accept.
      // So we expect it to re-run together with MiddleA and MiddleB which do.
      moduleSystem.__accept(
        3,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init LeafV2');
          module.exports = 3;
        },
        [],
        // Inverse dependency map.
        {
          3: [2, 1],
          2: [1],
          1: [0],
          0: [],
        },
        undefined,
      );

      expect(log).toEqual(['init LeafV2', 'init MiddleBV1', 'init MiddleAV1']);
      log = [];

      // This is achieved by running dependencies in a topological sort order
      expect(moduleSystem.__r(1)()).toBe(9); // Ensure edit propagated consistently

      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('provides fresh value for module.exports in parents', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = require(1);
          log.push('init FooV1 with BarValue = ' + BarValue);
          // This module accepts itself:
          module.exports = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          module.exports = 1;
          // This module will propagate to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init BarV1', 'init FooV1 with BarValue = 1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          module.exports = 2;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1 with BarValue = 2']);
      log = [];

      // Let's try this again.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          module.exports = 3;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1 with BarValue = 3']);
      log = [];

      // Now let's edit the parent which accepts itself.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = require(1);
          log.push('init FooV2 with BarValue = ' + BarValue);
          module.exports = function Foo() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // It should see a fresh version of the child.
      expect(log).toEqual(['init FooV2 with BarValue = 3']);
      log = [];

      // Verify editing the child didn't break after parent update.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV4');
          module.exports = 4;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV4', 'init FooV2 with BarValue = 4']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('provides fresh value for exports.* in parents', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = require(1).value;
          log.push('init FooV1 with BarValue = ' + BarValue);
          // This module accepts itself:
          exports.Bar = function Bar() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          exports.value = 1;
          // This module will propagate to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init BarV1', 'init FooV1 with BarValue = 1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          exports.value = 2;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1 with BarValue = 2']);
      log = [];

      // Let's try this again.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          exports.value = 3;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1 with BarValue = 3']);
      log = [];

      // Now let's edit the parent which accepts itself.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = require(1).value;
          log.push('init FooV2 with BarValue = ' + BarValue);
          exports.Bar = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // It should see a fresh version of the child.
      expect(log).toEqual(['init FooV2 with BarValue = 3']);
      log = [];

      // Verify editing the child didn't break after parent update.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV4');
          exports.value = 4;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV4', 'init FooV2 with BarValue = 4']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('provides fresh value for ES6 named import in parents', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = importAll(1).value;
          log.push('init FooV1 with BarValue = ' + BarValue);
          // This module accepts itself:
          exports.__esModule = true;
          exports.Foo = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          exports.__esModule = true;
          exports.value = 1;
          // This module will propagate to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init BarV1', 'init FooV1 with BarValue = 1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          exports.__esModule = true;
          exports.value = 2;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1 with BarValue = 2']);
      log = [];

      // Let's try this again.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          exports.__esModule = true;
          exports.value = 3;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1 with BarValue = 3']);
      log = [];

      // Now let's edit the parent which accepts itself.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = importAll(1).value;
          log.push('init FooV2 with BarValue = ' + BarValue);
          exports.__esModule = true;
          exports.Foo = function Foo() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // It should see a fresh version of the child.
      expect(log).toEqual(['init FooV2 with BarValue = 3']);
      log = [];

      // Verify editing the child didn't break after parent update.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV4');
          exports.__esModule = true;
          exports.value = 4;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV4', 'init FooV2 with BarValue = 4']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('provides fresh value for ES6 default import in parents', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = importDefault(1);
          log.push('init FooV1 with BarValue = ' + BarValue);
          // This module accepts itself:
          exports.__esModule = true;
          exports.default = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          exports.__esModule = true;
          exports.default = 1;
          // This module will propagate to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init BarV1', 'init FooV1 with BarValue = 1']);
      log = [];

      // We edited Bar, but it doesn't accept.
      // So we expect it to re-run together with Foo which does.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          exports.__esModule = true;
          exports.default = 2;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2', 'init FooV1 with BarValue = 2']);
      log = [];

      // Let's try this again.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          exports.__esModule = true;
          exports.default = 3;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1 with BarValue = 3']);
      log = [];

      // Now let's edit the parent which accepts itself.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          const BarValue = importDefault(1);
          log.push('init FooV2 with BarValue = ' + BarValue);
          exports.__esModule = true;
          exports.default = function Foo() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // It should see a fresh version of the child.
      expect(log).toEqual(['init FooV2 with BarValue = 3']);
      log = [];

      // Verify editing the child didn't break after parent update.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV4');
          exports.__esModule = true;
          exports.default = 4;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV4', 'init FooV2 with BarValue = 4']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('stops update propagation after module-level errors', () => {
      let redboxErrors = [];
      moduleSystem.ErrorUtils = {
        reportFatalError(e) {
          redboxErrors.push(e);
        },
      };

      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
          module.exports = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = 'V1';
          log.push('init BarV1');
          // This module normally propagates to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We only edited Bar.
      // Normally it would propagate to the parent.
      // But the error should stop the propagation early.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = 'V2';
          log.push('init BarV2');
          throw new Error('init error during BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV2']); // No 'init FooV1'
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV2');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the previous export.
      expect(moduleSystem.__r(1)).toBe('V1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Let's make another error.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          throw new Error('init error during BarV3');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV3']);
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV3');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the last successful export.
      expect(moduleSystem.__r(1)).toBe('V1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Finally, let's fix the code.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = 'V3';
          log.push('init BarV3');
          // This module propagates to the parent.
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3', 'init FooV1']); // Includes the parent.
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We should now see the "new" exports.
      expect(moduleSystem.__r(1)).toBe('V3');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('can continue hot updates after module-level errors with module.exports', () => {
      let redboxErrors = [];
      moduleSystem.ErrorUtils = {
        reportFatalError(e) {
          redboxErrors.push(e);
        },
      };

      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          // This module accepts itself:
          module.exports = function BarV1() {};
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We only edited Bar, and it accepted.
      // So we expect it to re-run alone.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = function BarV2() {};
          log.push('init BarV2');
          throw new Error('init error during BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV2']);
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV2');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the previous export.
      expect(moduleSystem.__r(1).name).toBe('BarV1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Let's make another error.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          throw new Error('init error during BarV3');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV3']);
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV3');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the last successful export.
      expect(moduleSystem.__r(1).name).toBe('BarV1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Finally, let's fix the code.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          // This module accepts itself:
          module.exports = function BarV3() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3']);
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We should now see the "new" exports.
      expect(moduleSystem.__r(1).name).toBe('BarV3');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('can continue hot updates after module-level errors with ES6 exports', () => {
      let redboxErrors = [];
      moduleSystem.ErrorUtils = {
        reportFatalError(e) {
          redboxErrors.push(e);
        },
      };

      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          importDefault(1);
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          // This module accepts itself:
          exports.__esModule = true;
          exports.default = function BarV1() {};
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We only edited Bar, and it accepted.
      // So we expect it to re-run alone.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          exports.default = function BarV2() {};
          log.push('init BarV2');
          throw new Error('init error during BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV2']);
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV2');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the previous export.
      expect(moduleSystem.__r.importDefault(1).name).toBe('BarV1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Let's make another error.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          throw new Error('init error during BarV3');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );

      expect(log).toEqual(['init BarV3']);
      expect(redboxErrors).toHaveLength(1);
      expect(redboxErrors[0].message).toBe('init error during BarV3');
      log = [];
      redboxErrors = [];

      // Because of the failure, we keep seeing the last successful export.
      expect(moduleSystem.__r.importDefault(1).name).toBe('BarV1');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      // Finally, let's fix the code.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          // This module accepts itself:
          exports.__esModule = true;
          exports.default = function BarV3() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3']);
      expect(redboxErrors).toHaveLength(0);
      log = [];
      redboxErrors = [];

      // We should now see the "new" exports.
      expect(moduleSystem.__r.importDefault(1).name).toBe('BarV3');
      expect(log).toHaveLength(0);
      expect(redboxErrors).toHaveLength(0);

      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('does not accumulate stale exports over time', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          const BarExports = require(1);
          log.push(
            'init FooV1 with BarExports = ' + JSON.stringify(BarExports),
          );
          // This module accepts itself:
          module.exports = function Foo() {};
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          exports.a = 1;
          exports.b = 2;
          // This module will propagate to the parent.
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual([
        'init BarV1',
        'init FooV1 with BarExports = {"a":1,"b":2}',
      ]);
      log = [];

      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          // These are completely different exports:
          exports.c = 3;
          exports.d = 4;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // Make sure we don't see {a, b} anymore.
      expect(log).toEqual([
        'init BarV2',
        'init FooV1 with BarExports = {"c":3,"d":4}',
      ]);
      log = [];

      // Also edit the parent and verify the same again.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          const BarExports = require(1);
          log.push(
            'init FooV2 with BarExports = ' + JSON.stringify(BarExports),
          );
          // This module accepts itself:
          module.exports = function Foo() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init FooV2 with BarExports = {"c":3,"d":4}']);
      log = [];

      // Temporarily crash the child.
      expect(() => {
        moduleSystem.__accept(
          1,
          (global, require, importDefault, importAll, module, exports) => {
            throw new Error('oh no');
          },
          [],
          {1: [0], 0: []},
          undefined,
        );
      }).toThrow('oh no');
      expect(log).toEqual([]);
      log = [];

      // Try one last time to edit the child.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          // These are completely different exports:
          exports.e = 5;
          exports.f = 6;
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual([
        'init BarV3',
        'init FooV2 with BarExports = {"e":5,"f":6}',
      ]);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('bails out if update bubbles to the root via the only path', () => {
      let log = [];

      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      log = [];

      // Neither Bar nor Foo accepted, so update reached the root.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // We know that neither of them accepted, so we don't re-run them.
      expect(log).toEqual([]);
      log = [];
      jest.runAllTimers();

      // Expect full refresh.
      expect(Refresh.performReactRefresh).not.toHaveBeenCalled();
      expect(Refresh.performFullRefresh).toHaveBeenCalled();
    });

    test('bails out if the update bubbles to the root via one of the paths', () => {
      let log = [];

      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
          require(2);
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          require(3);
          module.exports = function Bar() {}; // Accepts itself
        },
      );
      createModule(
        moduleSystem,
        2,
        'baz.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BazV1');
          require(3);
          // This one doesn't accept itself, causing updates to Qux
          // to bubble through the root.
        },
      );
      createModule(
        moduleSystem,
        3,
        'qux.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init QuxV1');
          // Doesn't accept itself, and only one its parent path accepts.
        },
      );

      moduleSystem.__r(0);
      expect(log).toEqual([
        'init FooV1',
        'init BarV1',
        'init QuxV1',
        'init BazV1',
      ]);
      log = [];

      // Edit Bar. It should self-accept.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          require(3);
          module.exports = function Bar() {}; // Accepts itself
        },
        [],
        {3: [1, 2], 2: [0], 1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV2']);
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
      log = [];

      // Edit Qux. It should bubble. Baz accepts the update, Bar won't.
      // So this update should not even attempt to run those factories
      // because we know we'd bubble through the root if we tried.
      moduleSystem.__accept(
        3,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init QuxV2');
          // Doesn't accept itself, and only one its parent path accepts.
        },
        [],
        {3: [1, 2], 2: [0], 1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual([]);
      log = [];

      // Expect full refresh.
      expect(Refresh.performReactRefresh).not.toHaveBeenCalled();
      expect(Refresh.performFullRefresh).toHaveBeenCalled();
    });

    test('propagates a module that stops accepting in next version', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          require(1);
          module.exports = function Foo() {}; // Accept in parent
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
          module.exports = function Bar() {}; // Accept in child
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1', 'init BarV1']);
      log = [];

      // Now let's change the child to *not* accept itself.
      // We'll expect that now the parent will handle the evaluation.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // We re-run Bar and expect to stop there. However,
      // it didn't export a component, so we go higher.
      // We stop at Foo which currently _does_ export a component.
      expect(log).toEqual(['init BarV2', 'init FooV1']);
      log = [];

      // Change it back so that the child accepts itself.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // Since the export list changed, we have to re-run both the parent
      // and the child.
      expect(log).toEqual(['init BarV2', 'init FooV1']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();

      // Bit editing the child alone now doesn't reevaluate the parent.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV3');
          module.exports = function Bar() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      expect(log).toEqual(['init BarV3']);
      log = [];
      jest.runAllTimers();

      // Finally, edit the parent in a way that changes the export.
      // It would still be accepted on its own -- but it's incompatible
      // with the past version which didn't have two exports.
      moduleSystem.__accept(
        0,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV2');
          exports.Foo = function Foo() {};
          exports.FooFoo = function FooFoo() {};
        },
        [],
        {1: [0], 0: []},
        undefined,
      );
      // We thought it would get accepted, but a change in exports means
      // we would have to evaluate the parents too. However, it's a root.
      expect(log).toEqual(['init FooV2']);
      log = [];
      jest.runAllTimers();
      // Therefore, we do a full reload.
      expect(Refresh.performFullRefresh).toHaveBeenCalled();
    });

    test('can replace a module before it is loaded', () => {
      let log = [];
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);
      createModule(
        moduleSystem,
        0,
        'foo.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init FooV1');
          exports.loadBar = function () {
            require(1);
          };
        },
      );
      createModule(
        moduleSystem,
        1,
        'bar.js',
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV1');
        },
      );
      moduleSystem.__r(0);
      expect(log).toEqual(['init FooV1']);
      log = [];

      // Replace Bar before it's loaded.
      moduleSystem.__accept(
        1,
        (global, require, importDefault, importAll, module, exports) => {
          log.push('init BarV2');
        },
        [],
        {1: [], 0: []},
        undefined,
      );
      expect(log).toEqual([]);
      log = [];

      // Now force Bar to load. It should use the latest version.
      moduleSystem.__r(0).loadBar();
      expect(log).toEqual(['init BarV2']);
      log = [];
      jest.runAllTimers();
      expect(Refresh.performReactRefresh).not.toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });

    test('bails out if the update involves a cycle', () => {
      // NOTE: A sufficiently clever algorithm may be able to avoid bailing out
      // in some cases, but right now this is how we handle cycles; it beats
      // leaving stale versions of updated modules in the graph.

      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);

      // This is the module graph:
      // ┌─────────┐      ┌─────────┐ ────▶ ┌─────────┐
      // |  Root*  | ───▶ │ MiddleA │ ◀──── | MiddleC |
      // └─────────┘      └─────────┘       └─────────┘
      //                     │ ▲              |
      //                     │ │              |
      //                     ▼ │              ▼
      //                  ┌─────────┐       ┌────────┐
      //                  | MiddleB | ────▶ |  Leaf  |
      //                  └─────────┘       └────────┘
      //
      // * - refresh boundary (exports a component)

      const ids = Object.fromEntries([
        ['root.js', 0],
        ['middleA.js', 1],
        ['middleB.js', 2],
        ['middleC.js', 3],
        ['leaf.js', 4],
      ]);

      createModule(
        moduleSystem,
        ids['root.js'],
        'root.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['middleA.js']);
          module.exports = function Root() {};
        },
      );
      createModule(
        moduleSystem,
        ids['middleA.js'],
        'middleA.js',
        (global, require, importDefault, importAll, module, exports) => {
          const MB = require(ids['middleB.js']);
          require(ids['middleC.js']);
          module.exports = MB;
        },
      );
      createModule(
        moduleSystem,
        ids['middleB.js'],
        'middleB.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['middleA.js']);
          const L = require(ids['leaf.js']); // Import leaf
          module.exports = L;
        },
      );
      createModule(
        moduleSystem,
        ids['middleC.js'],
        'middleC.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['middleA.js']);
          require(ids['leaf.js']);
          module.exports = 0;
        },
      );
      createModule(
        moduleSystem,
        ids['leaf.js'],
        'leaf.js',
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = 'version 1';
        },
      );
      moduleSystem.__r(ids['root.js']);

      expect(moduleSystem.__r('middleA.js')).toBe('version 1');

      moduleSystem.__accept(
        ids['leaf.js'],
        (global, require, importDefault, importAll, module, exports) => {
          module.exports = 'version 2';
        },
        [],
        // Inverse dependency map.
        {
          [ids['leaf.js']]: [ids['middleC.js'], ids['middleB.js']],
          [ids['middleC.js']]: [ids['middleA.js']],
          [ids['middleB.js']]: [ids['middleA.js']],
          [ids['middleA.js']]: [
            ids['middleC.js'],
            ids['middleB.js'],
            ids['root.js'],
          ],
          [ids['root.js']]: [],
        },
        undefined,
      );

      jest.runAllTimers();

      expect(Refresh.performReactRefresh).not.toHaveBeenCalled();
      expect(Refresh.performFullRefresh).toHaveBeenCalled();
    });

    test('performs an update when there is an unaffected cycle', () => {
      createModuleSystem(moduleSystem, true, '');
      const Refresh = createReactRefreshMock(moduleSystem);

      // This is the module graph:
      //                 ┌───────────────────┐
      //                 │                   ▼
      // ┌───────┐     ┌───┐     ┌───┐     ┌───┐
      // │ Root* │ ──▶ │ A │ ──▶ │ B │ ──▶ │ C │
      // └───────┘     └───┘     └───┘     └───┘
      //                           ▲         │
      //                           └─────────┘
      // * - refresh boundary (exports a component)

      const ids = Object.fromEntries([
        ['root.js', 0],
        ['A.js', 1],
        ['B.js', 2],
        ['C.js', 3],
      ]);

      createModule(
        moduleSystem,
        ids['root.js'],
        'root.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['A.js']);
          module.exports = function Root() {};
        },
      );
      createModule(
        moduleSystem,
        ids['A.js'],
        'A.js',
        (global, require, importDefault, importAll, module, exports) => {
          const B = require(ids['B.js']);
          const C = require(ids['C.js']);
          module.exports = 'A = ' + B + C + ' version 1';
        },
      );
      createModule(
        moduleSystem,
        ids['B.js'],
        'B.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['C.js']);
          module.exports = 'B';
        },
      );
      createModule(
        moduleSystem,
        ids['C.js'],
        'C.js',
        (global, require, importDefault, importAll, module, exports) => {
          require(ids['B.js']);
          module.exports = 'C';
        },
      );
      moduleSystem.__r(ids['root.js']);

      expect(moduleSystem.__r(ids['A.js'])).toBe('A = BC version 1');

      moduleSystem.__accept(
        ids['A.js'],
        (global, require, importDefault, importAll, module, exports) => {
          const B = require(ids['B.js']);
          const C = require(ids['C.js']);
          module.exports = 'A = ' + B + C + ' version 2';
        },
        [],
        // Inverse dependency map.
        {
          [ids['root.js']]: [],
          [ids['A.js']]: [ids['root.js']],
          [ids['B.js']]: [ids['A.js'], ids['C.js']],
          [ids['C.js']]: [ids['A.js'], ids['B.js']],
        },
        undefined,
      );

      expect(moduleSystem.__r(ids['A.js'])).toBe('A = BC version 2');

      jest.runAllTimers();

      expect(Refresh.performReactRefresh).toHaveBeenCalled();
      expect(Refresh.performFullRefresh).not.toHaveBeenCalled();
    });
  });

  describe('live bindings', () => {
    // As Metro's transformer builds the module system with, or without,
    // `unstable_liveBindings`. Without the constant at all, as elsewhere in
    // this file, the module system is the one built without.
    // eslint-disable-next-line no-new-func
    const createModuleSystemFor = new Function(
      'global',
      '__DEV__',
      '__METRO_GLOBAL_PREFIX__',
      '__METRO_LIVE_BINDINGS__',
      moduleSystemCode,
    );
    const createLiveModuleSystem = dev =>
      createModuleSystemFor(moduleSystem, dev, '', true);
    // As Metro defines a module with `unstable_liveBindings`, with its flags
    // before its name.
    const createLiveModule = (
      moduleSystem,
      moduleId,
      verboseName,
      factory,
      dependencyMap = [],
      flags = 0,
    ) => moduleSystem.__d(factory, moduleId, dependencyMap, flags, verboseName);

    describe.each([[false], [true]])(
      'in the default import slot (dev: %s)',
      dev => {
        test('factories read the default export through an object', () => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'foo.js',
            (global, require, importDefault, importAll, module, exports) => {
              const esModule = importDefault(1);
              expect(esModule).toBe(require(1));
              expect(esModule.default).toBe('bar');
              esModule.setDefault('baz');
              expect(esModule.default).toBe('baz');
              expect(importDefault(1)).toBe(esModule);
              expect(importDefault(2)).toEqual({default: {bar: 'bar'}});
              expect(importDefault(2).default).toBe(require(2));
              expect(importDefault(3)).toEqual({default: null});
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'bar.js',
            (global, require, importDefault, importAll, module, exports) => {
              exports.__esModule = true;
              exports.default = 'bar';
              exports.setDefault = value => {
                exports.default = value;
              };
            },
          );

          createLiveModule(
            moduleSystem,
            2,
            'baz.js',
            (global, require, importDefault, importAll, module, exports) => {
              module.exports = {bar: 'bar'};
            },
          );

          createLiveModule(
            moduleSystem,
            3,
            'qux.js',
            (global, require, importDefault, importAll, module, exports) => {
              module.exports = null;
            },
          );

          expect.assertions(7);
          moduleSystem.__r(0);
        });

        test('factories read the default export of a module that is still loading', () => {
          createLiveModuleSystem(dev);
          let readDefault;

          createLiveModule(
            moduleSystem,
            0,
            'foo.js',
            (global, require, importDefault, importAll, module, exports) => {
              exports.__esModule = true;
              require(1);
              exports.default = 'foo';
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'bar.js',
            (global, require, importDefault, importAll, module, exports) => {
              const foo = importDefault(0);
              readDefault = () => foo.default;
              expect(readDefault()).toBe(undefined);
            },
          );

          moduleSystem.__r(0);
          expect(readDefault?.()).toBe('foo');
        });

        test('importDefault on require returns the default export', () => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'foo.js',
            (global, require, importDefault, importAll, module, exports) => {
              exports.__esModule = true;
              exports.default = 'foo';
            },
          );

          expect(moduleSystem.__r.importDefault(0)).toBe('foo');
        });

        test('caches what factories read once the module has loaded', () => {
          createLiveModuleSystem(dev);

          const reads = [];
          createLiveModule(
            moduleSystem,
            0,
            'cjs.js',
            (global, require, importDefault, importAll, module) => {
              reads.push(importDefault(0));
              module.exports = 'cjs';
            },
          );
          createLiveModule(
            moduleSystem,
            1,
            'bar.js',
            (global, require, importDefault) => {
              reads.push(importDefault(0), importDefault(0));
            },
          );

          moduleSystem.__r(1);
          expect(reads).toEqual([
            {default: {}},
            {default: 'cjs'},
            {default: 'cjs'},
          ]);
          expect(reads[2]).toBe(reads[1]);
          // Not what factories read.
          expect(moduleSystem.__r.importDefault(0)).toBe('cjs');
          if (dev) {
            expect(moduleSystem.__r.importDefault('cjs.js')).toBe('cjs');
          }
        });
      },
    );

    test.each([[false], [true]])(
      'factories get importDefault when built without (dev: %s)',
      dev => {
        createModuleSystemFor(moduleSystem, dev, '', false);

        createModule(
          moduleSystem,
          0,
          'foo.js',
          (global, require, importDefault, ...rest) => {
            expect(importDefault).toBe(require.importDefault);
            expect(rest.length).toBe(4);
          },
        );

        expect.assertions(2);
        moduleSystem.__r(0);
      },
    );

    describe('re-exports', () => {
      const esModule = exports =>
        Object.defineProperty(exports, '__esModule', {value: true});
      const isAccessor = (object, key) =>
        Object.getOwnPropertyDescriptor(object, key).get != null;

      test.each([[true], [false]])(
        'copies the final exports of a loaded module and forwards its accessors (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              const returned = dev
                ? linkExports(1, exports, ['a', 'count'], 'source.js')
                : linkExports(1, exports, ['a', 'count']);
              expect(returned).toBe(undefined);
              if (dev) {
                linkExports(1, exports, ['D', 'b'], ['default', 'a'], 's.js');
              } else {
                linkExports(1, exports, ['D', 'b'], ['default', 'a']);
              }
              linkExports(
                2,
                exports,
                ['C', 'x', 'lazy'],
                ['default', 'x', 'lazy'],
              );
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              let count = 0;
              Object.defineProperty(exports, 'count', {
                enumerable: true,
                get: () => count,
              });
              exports.a = 'a';
              exports.default = 'default';
              exports.increment = () => count++;
            },
          );

          let lazyReads = 0;
          createLiveModule(
            moduleSystem,
            2,
            'cjs.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              module.exports = {
                x: 'x',
                get lazy() {
                  return ++lazyReads;
                },
              };
            },
          );

          const barrel = moduleSystem.__r(0);
          expect(Object.keys(barrel)).toEqual([
            'a',
            'count',
            'D',
            'b',
            'C',
            'x',
            'lazy',
          ]);
          expect(barrel).toMatchObject({a: 'a', b: 'a', D: 'default', x: 'x'});
          expect(barrel.C).toBe(moduleSystem.__r(2));
          expect(
            ['a', 'b', 'D', 'C', 'x'].map(k => isAccessor(barrel, k)),
          ).toEqual([false, false, false, false, false]);

          expect(barrel.count).toBe(0);
          moduleSystem.__r(1).increment();
          expect(barrel.count).toBe(1);

          expect(lazyReads).toBe(0);
          expect(barrel.lazy).toBe(1);
        },
      );

      test.each([[false], [true]])(
        'forwards the exports of a loaded module that may reassign them (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);
          const reexport = (moduleId, link) =>
            createLiveModule(
              moduleSystem,
              moduleId,
              `barrel${moduleId}.js`,
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                link(linkExports, exports);
              },
            );
          reexport(1, (linkExports, exports) =>
            linkExports(0, exports, ['count', 'constant']),
          );
          reexport(2, (linkExports, exports) =>
            linkExports(0, ['count', 'constant'], exports),
          );
          reexport(3, (linkExports, exports) => linkExports(0, exports));
          // Required while counter.js is loading.
          reexport(4, (linkExports, exports) => linkExports(0, exports));
          createLiveModule(
            moduleSystem,
            0,
            'counter.js',
            (global, require, importDefault, importAll, module, exports) => {
              require(4);
              let count = 0;
              exports.count = count;
              exports.constant = 'constant';
              exports.increment = () => {
                exports.count = ++count;
              };
            },
            [],
            // Marked as an ES module (2) that may reassign its exports (8).
            10,
          );

          const counter = moduleSystem.__r(0);
          const barrels = [1, 2, 3, 4].map(moduleId =>
            moduleSystem.__r(moduleId),
          );
          expect(barrels.map(barrel => barrel.count)).toEqual([0, 0, 0, 0]);
          counter.increment();
          expect(
            barrels.map(barrel => [barrel.count, barrel.constant]),
          ).toEqual([
            [1, 'constant'],
            [1, 'constant'],
            [1, 'constant'],
            [1, 'constant'],
          ]);
        },
      );

      test.each([[true], [false]])(
        'forwards to a module that is still loading (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);
          const seen = [];

          createLiveModule(
            moduleSystem,
            0,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              // As for `export let count`, which is exported before any import
              // is evaluated and can't be read until it's initialized.
              Object.defineProperty(exports, 'count', {
                enumerable: true,
                get: () => count,
              });
              const barrel = require(1);
              seen.push([barrel.a, barrel.D]);
              expect(() => barrel.count).toThrow(ReferenceError);
              expect(() => barrel.renamed).toThrow(ReferenceError);
              exports.a = 'a';
              exports.default = 'default';
              // eslint-disable-next-line prefer-const
              let count = 0;
              count++;
              seen.push([barrel.a, barrel.D, barrel.count, barrel.renamed]);
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(
                0,
                exports,
                ['a', 'D', 'renamed'],
                ['a', 'default', 'count'],
              );
              linkExports(0, exports);
              linkExports(2, exports, ['C'], ['default']);
            },
          );

          createLiveModule(
            moduleSystem,
            2,
            'cjs.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              require(0);
              module.exports = 'cjs';
            },
          );

          moduleSystem.__r(2);
          expect(seen).toEqual([
            [undefined, undefined],
            ['a', 'default', 1, 1],
          ]);
          expect({...moduleSystem.__r(1)}).toEqual({
            a: 'a',
            D: 'default',
            renamed: 1,
            count: 1,
            C: 'cjs',
          });
        },
      );

      test('exports the default of a module that exports nothing', () => {
        createLiveModuleSystem(false);

        createLiveModule(
          moduleSystem,
          0,
          'barrel.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            linkExports(1, exports, ['D'], ['default']);
          },
        );
        createLiveModule(
          moduleSystem,
          1,
          'cjs.js',
          (global, require, importDefault, importAll, module) => {
            module.exports = null;
          },
        );

        expect({...moduleSystem.__r(0)}).toEqual({D: null});
      });

      test('keeps Fast Refresh from reading an export that is forwarded', () => {
        createLiveModuleSystem(true);
        const Refresh = createReactRefreshMock(moduleSystem);
        jest.spyOn(Refresh, 'register');

        createLiveModule(
          moduleSystem,
          0,
          'source.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            Object.defineProperty(exports, 'count', {
              enumerable: true,
              get: () => count,
            });
            // Loads the barrel, whose exports are registered before `count`
            // can be read.
            require(1);
            // eslint-disable-next-line prefer-const
            let count = 0;
            count++;
          },
        );

        let lazyReads = 0;
        createLiveModule(
          moduleSystem,
          1,
          'barrel.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            linkExports(0, exports, ['count']);
            linkExports(2, exports, ['lazy', 'Component']);
          },
        );

        const Component = function Component() {};
        createLiveModule(
          moduleSystem,
          2,
          'cjs.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            module.exports = {
              get lazy() {
                return ++lazyReads;
              },
              Component,
            };
          },
        );

        moduleSystem.__r(0);
        expect(lazyReads).toBe(0);
        const barrel = moduleSystem.__r(1);
        expect(barrel.count).toBe(1);
        const registered = Refresh.register.mock.calls
          .map(([, id]) => id.match(/1 %exports% (.+)$/)?.[1])
          .filter(Boolean);
        expect(registered).toEqual(['Component']);
      });

      test('keeps Fast Refresh from reading a lazy export', () => {
        createLiveModuleSystem(true);
        const Refresh = createReactRefreshMock(moduleSystem);
        jest.spyOn(Refresh, 'register');

        const evaluated = [];
        createLiveModule(
          moduleSystem,
          0,
          'barrel.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            linkExports(1, ['Component'], exports);
          },
        );
        createLiveModule(
          moduleSystem,
          1,
          'source.js',
          (global, require, importDefault, importAll, module, exports) => {
            evaluated.push('source');
            esModule(exports);
            exports.Component = function Component() {};
          },
        );

        const barrel = moduleSystem.__r(0);
        expect(evaluated).toEqual([]);
        expect(barrel.Component).toEqual(expect.any(Function));
        expect(evaluated).toEqual(['source']);
      });

      test('copies the lazy exports of a module that has loaded at once', () => {
        createLiveModuleSystem(false);

        createLiveModule(
          moduleSystem,
          0,
          'barrel.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            linkExports(1, ['Component', 'D'], exports, [
              'Component',
              'default',
            ]);
          },
        );
        createLiveModule(
          moduleSystem,
          1,
          'source.js',
          (global, require, importDefault, importAll, module, exports) => {
            esModule(exports);
            exports.Component = 'Component';
            exports.default = 'default';
          },
        );

        moduleSystem.__r(1);
        const barrel = moduleSystem.__r(0);
        expect(isAccessor(barrel, 'Component')).toBe(false);
        expect({...barrel}).toEqual({Component: 'Component', D: 'default'});
      });

      test('keeps the order of a barrel with many lazy exports', () => {
        createLiveModuleSystem(false);
        const namesOf = moduleId =>
          Array.from({length: 40}, (_, i) => `m${moduleId}e${i}`);

        createLiveModule(
          moduleSystem,
          0,
          'barrel.js',
          (
            global,
            require,
            importDefault,
            importAll,
            module,
            exports,
            dependencyMap,
            linkExports,
          ) => {
            esModule(exports);
            linkExports(1, namesOf(1), exports);
            linkExports(2, namesOf(2), exports);
          },
        );
        for (const moduleId of [1, 2]) {
          createLiveModule(
            moduleSystem,
            moduleId,
            `source${moduleId}.js`,
            (global, require, importDefault, importAll, module, exports) => {
              esModule(exports);
              for (const name of namesOf(moduleId)) {
                exports[name] = name;
              }
            },
          );
        }

        const barrel = moduleSystem.__r(0);
        const names = [...namesOf(1), ...namesOf(2)];
        expect(barrel.m2e5).toBe('m2e5');
        expect(Object.keys(barrel)).toEqual(names);
        expect(names.map(name => barrel[name])).toEqual(names);
        expect(Object.keys(barrel)).toEqual(names);
        expect(names.some(name => isAccessor(barrel, name))).toBe(false);
      });

      let caseIndex = 0;
      test.each([
        [64, 'lazy exports', true],
        [65, 'lazy exports', false],
        [65, 'exports through `export *` of a barrel', false],
      ])(
        'leaves a module with %i %s in fast mode in V8: %s',
        (count, kind, isFast) => {
          // Natives syntax is the only way to observe V8's mode.
          v8.setFlagsFromString('--allow-natives-syntax');
          // eslint-disable-next-line no-new-func
          const hasFastProperties = new Function(
            'object',
            'return %HasFastProperties(object)',
          );
          createLiveModuleSystem(false);
          // V8 switches an object to dictionary mode when it defines a getter
          // that another object defined first with another function, so each
          // case has its own names.
          const prefix = `case${caseIndex++}e`;
          const names = Array.from({length: count}, (_, i) => prefix + i);
          createLiveModule(
            moduleSystem,
            0,
            'index.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              exports.own = 'own';
              linkExports(1, exports);
            },
          );
          createLiveModule(
            moduleSystem,
            1,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(2, names, exports);
            },
          );
          createLiveModule(
            moduleSystem,
            2,
            'source.js',
            (global, require, importDefault, importAll, module, exports) => {
              esModule(exports);
              for (const name of names) {
                exports[name] = name;
              }
            },
          );

          const reexports = moduleSystem.__r(kind === 'lazy exports' ? 1 : 0);
          expect(hasFastProperties(reexports)).toBe(isFast);
          expect(reexports[names[0]]).toBe(names[0]);
          expect(hasFastProperties(reexports)).toBe(isFast);
        },
      );

      test.each([[true], [false]])(
        'exports all but the default export and those already defined (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              exports.own = undefined;
              if (dev) {
                linkExports(1, exports, 'source.js');
              } else {
                linkExports(1, exports);
              }
              linkExports(2, exports);
              linkExports(3, exports);
              exports.own = 'own';
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              exports.__esModule = true;
              exports.default = 'default';
              exports.own = 'star';
              exports.a = 'a';
              Object.defineProperty(exports, 'accessor', {
                enumerable: true,
                get: () => 'accessor',
              });
              Object.defineProperty(exports, 'hidden', {value: 'hidden'});
            },
          );

          createLiveModule(
            moduleSystem,
            2,
            'cjs.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              module.exports = {a: 'second', b: 'b'};
            },
          );

          createLiveModule(
            moduleSystem,
            3,
            'empty.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              module.exports = null;
            },
          );

          const barrel = moduleSystem.__r(0);
          expect({...barrel}).toEqual({
            own: 'own',
            a: 'a',
            accessor: 'accessor',
            b: 'b',
          });
          expect(isAccessor(barrel, 'a')).toBe(false);
          expect(isAccessor(barrel, 'accessor')).toBe(true);
        },
      );

      test.each([[true], [false]])(
        'copies the exports of a module that exports only its own values (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);
          const seen = [];

          createLiveModule(
            moduleSystem,
            0,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              exports.own = undefined;
              if (dev) {
                linkExports(1, exports, 'values.js');
                linkExports(1, exports, ['D', 'b'], ['default', 'b'], 'v.js');
              } else {
                linkExports(1, exports);
                linkExports(1, exports, ['D', 'b'], ['default', 'b']);
              }
              linkExports(2, exports);
              if (dev) {
                linkExports(3, ['L'], exports, ['c'], 'lazy.js');
              } else {
                linkExports(3, ['L'], exports, ['c']);
              }
              exports.own = 'own';
            },
            [],
            2,
          );

          createLiveModule(
            moduleSystem,
            1,
            'values.js',
            (global, require, importDefault, importAll, module, exports) => {
              exports.default = 'default';
              exports.own = 'star';
              exports.a = 'a';
              // The flag is trusted, so this is copied like a value.
              Object.defineProperty(exports, 'b', {
                enumerable: true,
                get: () => 'b',
              });
            },
            [],
            6,
          );

          // Re-exported while it is loading, so the barrel can't copy what it
          // has yet to export.
          createLiveModule(
            moduleSystem,
            2,
            'loading.js',
            (global, require, importDefault, importAll, module, exports) => {
              exports.early = 'early';
              seen.push({...require(0)});
              exports.early = 'changed';
              exports.late = 'late';
            },
            [],
            6,
          );

          createLiveModule(
            moduleSystem,
            3,
            'lazy.js',
            (global, require, importDefault, importAll, module, exports) => {
              Object.defineProperty(exports, 'c', {
                enumerable: true,
                get: () => 'c',
              });
            },
            [],
            6,
          );

          moduleSystem.__r(2);
          const barrel = moduleSystem.__r(0);
          expect(seen).toEqual([
            {own: 'own', a: 'a', b: 'b', D: 'default', early: 'early', L: 'c'},
          ]);
          expect({...barrel}).toEqual({
            own: 'own',
            a: 'a',
            b: 'b',
            D: 'default',
            early: 'changed',
            late: 'late',
            L: 'c',
          });
          expect(barrel.__esModule).toBe(true);
          for (const key of ['own', 'a', 'b', 'D', 'L']) {
            expect(isAccessor(barrel, key)).toBe(false);
          }
          expect(isAccessor(barrel, 'early')).toBe(true);
        },
      );

      test.each([[true], [false]])(
        'completes exporting all of a module once it has loaded (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);
          const seen = [];

          createLiveModule(
            moduleSystem,
            0,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              exports.early = 'early';
              const barrel = require(1);
              require(2);
              exports.late = 'late';
              exports.own = 'star';
              exports.default = 'default';
              seen.push(Object.keys(barrel));
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              exports.own = undefined;
              linkExports(0, exports);
              exports.own = 'own';
            },
          );

          createLiveModule(
            moduleSystem,
            2,
            'other-barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(0, exports);
            },
          );

          moduleSystem.__r(0);
          expect(seen).toEqual([['own', 'early']]);
          expect({...moduleSystem.__r(1)}).toEqual({
            own: 'own',
            early: 'early',
            late: 'late',
          });
          expect({...moduleSystem.__r(2)}).toEqual({
            early: 'early',
            late: 'late',
            own: 'star',
          });
          expect(isAccessor(moduleSystem.__r(1), 'late')).toBe(false);
          // The module is in its usual state once it has loaded.
          expect(moduleSystem.__r(0)).toBe(moduleSystem.__r(0));
          expect(moduleSystem.__r.importDefault(0)).toBe('default');
        },
      );

      test.each([[true], [false]])(
        'completes exporting all of a module that ends with no exports (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'cjs.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              exports.a = 'a';
              require(1);
              module.exports = null;
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(0, exports);
              exports.own = 'own';
            },
          );

          expect(moduleSystem.__r(0)).toBe(null);
          expect({...moduleSystem.__r(1)}).toEqual({a: 'a', own: 'own'});
        },
      );

      test('exports only the names given from a module that is waiting to export all of another', () => {
        createLiveModuleSystem(false);

        createLiveModule(
          moduleSystem,
          0,
          'source.js',
          (global, require, ...rest) => {
            const exports = rest[3];
            esModule(exports);
            require(1);
            require(2);
            exports.a = 'a';
            exports.b = 'b';
          },
        );

        createLiveModule(moduleSystem, 1, 'barrel.js', (...args) => {
          const [exports, , linkExports] = args.slice(5);
          esModule(exports);
          linkExports(0, exports);
        });

        createLiveModule(moduleSystem, 2, 'named.js', (...args) => {
          const [exports, , linkExports] = args.slice(5);
          esModule(exports);
          linkExports(1, exports, ['a']);
        });

        moduleSystem.__r(0);
        expect({...moduleSystem.__r(1)}).toEqual({a: 'a', b: 'b'});
        expect({...moduleSystem.__r(2)}).toEqual({a: 'a'});
      });

      test.each([[true], [false]])(
        'stops waiting to export all of a module that throws (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              exports.early = 'early';
              require(1);
              throw new Error('source failed');
            },
          );

          createLiveModule(
            moduleSystem,
            1,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(0, exports);
              exports.own = 'own';
            },
          );

          createLiveModule(
            moduleSystem,
            2,
            'later-barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(1, exports);
            },
          );

          createLiveModule(
            moduleSystem,
            3,
            'named-barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(1, exports, ['own']);
            },
          );

          expect(() => moduleSystem.__r(0)).toThrow('source failed');
          expect(() => moduleSystem.__r(0)).toThrow('source failed');
          expect({...moduleSystem.__r(1)}).toEqual({
            early: 'early',
            own: 'own',
          });
          expect({...moduleSystem.__r(2)}).toEqual({
            early: 'early',
            own: 'own',
          });
          // The barrel has nothing more to come, so its exports are copied.
          expect(
            Object.getOwnPropertyDescriptor(moduleSystem.__r(3), 'own'),
          ).toEqual({
            configurable: true,
            enumerable: true,
            value: 'own',
            writable: true,
          });
        },
      );

      test.each([[true], [false]])(
        'completes exporting all through a chain of modules (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);

          createLiveModule(
            moduleSystem,
            0,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              // Loads 2, which finishes before this module does.
              require(1);
              // Exports from 2 when it has loaded, but still waits for this.
              require(3);
              // Exports from 4, which loads within it and waits for this.
              require(5);
              // Exports `late` by name from 2, which doesn't have it yet.
              require(8);
              exports.late = 'late';
            },
          );

          const barrel = (id, sourceId) =>
            createLiveModule(
              moduleSystem,
              id,
              'barrel' + id + '.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                linkExports(sourceId, exports);
                exports['own' + id] = id;
              },
            );
          barrel(1, 2);
          barrel(2, 0);
          barrel(3, 2);

          createLiveModule(
            moduleSystem,
            5,
            'barrel5.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              // 6 starts loading 4, then exports from it while it's loading.
              require(6);
            },
          );
          createLiveModule(
            moduleSystem,
            4,
            'barrel4.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(0, exports);
              require(7);
              exports.own4 = 4;
            },
          );
          createLiveModule(
            moduleSystem,
            6,
            'barrel6.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              require(4);
            },
          );
          barrel(7, 4);
          createLiveModule(
            moduleSystem,
            8,
            'named.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(2, exports, ['late', 'own2']);
            },
          );

          moduleSystem.__r(0);
          expect({...moduleSystem.__r(2)}).toEqual({own2: 2, late: 'late'});
          expect({...moduleSystem.__r(8)}).toEqual({late: 'late', own2: 2});
          expect({...moduleSystem.__r(1)}).toEqual({
            own1: 1,
            own2: 2,
            late: 'late',
          });
          expect({...moduleSystem.__r(3)}).toEqual({
            own3: 3,
            own2: 2,
            late: 'late',
          });
          expect({...moduleSystem.__r(4)}).toEqual({own4: 4, late: 'late'});
          expect({...moduleSystem.__r(7)}).toEqual({
            own7: 7,
            own4: 4,
            late: 'late',
          });
        },
      );

      describe('lazy', () => {
        const defineSource = (id, evaluated) =>
          createLiveModule(
            moduleSystem,
            id,
            'source.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              evaluated.push('source');
              esModule(exports);
              let count = 0;
              Object.defineProperty(exports, 'count', {
                enumerable: true,
                get: () => count,
              });
              exports.a = 'a';
              exports.default = 'default';
              exports.increment = () => count++;
            },
          );

        test.each([[true], [false]])(
          'loads a module when one of its re-exports is first read, then copies its final exports (dev: %s)',
          dev => {
            createLiveModuleSystem(dev);
            const evaluated = [];

            createLiveModule(
              moduleSystem,
              0,
              'barrel.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                const returned = dev
                  ? linkExports(1, ['a', 'count'], exports, 'source.js')
                  : linkExports(1, ['a', 'count'], exports);
                expect(returned).toBe(undefined);
                if (dev) {
                  linkExports(1, ['D', 'b'], exports, ['default', 'a'], 's.js');
                } else {
                  linkExports(1, ['D', 'b'], exports, ['default', 'a']);
                }
                linkExports(2, ['C', 'x'], exports, ['default', 'x']);
              },
            );
            defineSource(1, evaluated);
            createLiveModule(
              moduleSystem,
              2,
              'cjs.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                evaluated.push('cjs');
                module.exports = {x: 'x'};
              },
            );

            const barrel = moduleSystem.__r(0);
            expect(Object.keys(barrel)).toEqual([
              'a',
              'count',
              'D',
              'b',
              'C',
              'x',
            ]);
            expect(Object.keys(barrel).map(k => isAccessor(barrel, k))).toEqual(
              [true, true, true, true, true, true],
            );
            expect(evaluated).toEqual([]);
            // A getter alone, as an ES module's exports can't be assigned to.
            expect(Object.getOwnPropertyDescriptor(barrel, 'a')?.set).toBe(
              undefined,
            );

            // Reading one export defines every export of the same declaration.
            expect(barrel.a).toBe('a');
            expect(evaluated).toEqual(['source']);
            // As an export that was copied where the re-export ran.
            expect(Object.getOwnPropertyDescriptor(barrel, 'a')).toEqual({
              configurable: true,
              enumerable: true,
              value: 'a',
              writable: true,
            });
            expect(Object.keys(barrel).map(k => isAccessor(barrel, k))).toEqual(
              [false, true, true, true, true, true],
            );
            expect(barrel.count).toBe(0);
            moduleSystem.__r(1).increment();
            expect(barrel.count).toBe(1);

            expect(barrel.D).toBe('default');
            expect(barrel.b).toBe('a');
            expect(isAccessor(barrel, 'D')).toBe(false);
            expect(isAccessor(barrel, 'b')).toBe(false);
            expect(evaluated).toEqual(['source']);

            expect(barrel.x).toBe('x');
            expect(barrel.C).toBe(moduleSystem.__r(2));
            expect(isAccessor(barrel, 'C')).toBe(false);
            expect(isAccessor(barrel, 'x')).toBe(false);
            expect(evaluated).toEqual(['source', 'cjs']);
            expect(Object.keys(barrel)).toEqual([
              'a',
              'count',
              'D',
              'b',
              'C',
              'x',
            ]);
          },
        );

        test.each([[true], [false]])(
          'forwards to a module that reads its own re-export while loading (dev: %s)',
          dev => {
            createLiveModuleSystem(dev);
            const seen = [];

            createLiveModule(
              moduleSystem,
              0,
              'barrel.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                linkExports(1, ['a', 'D'], exports, ['a', 'default']);
                linkExports(2, ['C'], exports, ['default']);
              },
            );
            createLiveModule(
              moduleSystem,
              1,
              'source.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                const barrel = require(0);
                seen.push([barrel.a, barrel.D]);
                exports.a = 'a';
                exports.default = 'default';
                seen.push([barrel.a, barrel.D]);
              },
            );
            createLiveModule(
              moduleSystem,
              2,
              'cjs.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                seen.push(require(0).C);
                module.exports = 'cjs';
                seen.push(require(0).C);
              },
            );

            const barrel = moduleSystem.__r(0);
            // The first read, here, loads the module, which reads it again.
            expect(barrel.a).toBe('a');
            expect(barrel.D).toBe('default');
            expect(barrel.C).toBe('cjs');
            expect(seen).toEqual([
              [undefined, undefined],
              ['a', 'default'],
              // The exports that cjs.js had when it began to load.
              {},
              'cjs',
            ]);
            // The module had loaded by the time the first read returned.
            expect(['a', 'D', 'C'].map(k => isAccessor(barrel, k))).toEqual([
              false,
              false,
              false,
            ]);
          },
        );

        test.each([[true], [false]])(
          'forwards to a module that is still loading when its re-export is first read (dev: %s)',
          dev => {
            createLiveModuleSystem(dev);
            const seen = [];

            createLiveModule(
              moduleSystem,
              0,
              'source.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                const barrel = require(1);
                seen.push(barrel.a);
                exports.a = 'a';
                seen.push(barrel.a);
              },
            );
            createLiveModule(
              moduleSystem,
              1,
              'barrel.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                linkExports(0, ['a'], exports);
              },
            );

            moduleSystem.__r(0);
            expect(seen).toEqual([undefined, 'a']);
            expect(moduleSystem.__r(1).a).toBe('a');
          },
        );

        test('throws again on the next read if the module throws', () => {
          createLiveModuleSystem(false);
          let evaluations = 0;

          createLiveModule(
            moduleSystem,
            0,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(1, ['a'], exports);
            },
          );
          createLiveModule(moduleSystem, 1, 'source.js', () => {
            evaluations++;
            throw new Error('source.js failed');
          });

          const barrel = moduleSystem.__r(0);
          expect(() => barrel.a).toThrow('source.js failed');
          expect(() => barrel.a).toThrow('source.js failed');
          expect(evaluations).toBe(1);
          expect(isAccessor(barrel, 'a')).toBe(true);
        });

        test('throws on assignment to a lazy re-export', () => {
          createLiveModuleSystem(false);
          const evaluated = [];

          createLiveModule(
            moduleSystem,
            0,
            'barrel.js',
            (
              global,
              require,
              importDefault,
              importAll,
              module,
              exports,
              dependencyMap,
              linkExports,
            ) => {
              esModule(exports);
              linkExports(1, ['a'], exports);
            },
          );
          defineSource(1, evaluated);

          const barrel = moduleSystem.__r(0);
          expect(() => {
            barrel.a = 'b';
          }).toThrow(TypeError);
          expect(evaluated).toEqual([]);
          expect(barrel.a).toBe('a');
        });

        test.each([[true], [false]])(
          'keeps a lazy re-export lazy through `export *` and named re-exports (dev: %s)',
          dev => {
            createLiveModuleSystem(dev);
            const evaluated = [];

            createLiveModule(
              moduleSystem,
              0,
              'outer.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                linkExports(1, exports);
                linkExports(1, exports, ['b', 'n'], ['a', 'count']);
              },
            );
            createLiveModule(
              moduleSystem,
              1,
              'barrel.js',
              (
                global,
                require,
                importDefault,
                importAll,
                module,
                exports,
                dependencyMap,
                linkExports,
              ) => {
                esModule(exports);
                linkExports(2, ['a', 'count'], exports);
              },
            );
            defineSource(2, evaluated);

            const outer = moduleSystem.__r(0);
            expect(Object.keys(outer)).toEqual(['a', 'count', 'b', 'n']);
            expect(evaluated).toEqual([]);

            expect(outer.b).toBe('a');
            expect(evaluated).toEqual(['source']);
            expect(outer.a).toBe('a');
            expect(outer.count).toBe(0);
            expect(outer.n).toBe(0);
            moduleSystem.__r(2).increment();
            expect(outer.count).toBe(1);
            expect(outer.n).toBe(1);
            expect(
              ['a', 'count', 'b', 'n'].map(k => isAccessor(outer, k)),
            ).toEqual([false, true, false, true]);
            expect(() => {
              outer.count = 2;
            }).toThrow(TypeError);
          },
        );
      });
    });

    describe('modules defined as ES modules', () => {
      const MARKER = {
        configurable: false,
        enumerable: false,
        value: true,
        writable: false,
      };
      const marker = exports =>
        Object.getOwnPropertyDescriptor(exports, '__esModule');

      const defineWith =
        flags => (factory, moduleId, dependencyMap, verboseName, inverse) =>
          moduleSystem.__d(
            factory,
            moduleId,
            dependencyMap,
            flags,
            verboseName,
            inverse,
          );
      const defineCommonJS = defineWith(0);
      const defineESModule = defineWith(2);

      test('takes a production module without flags as one with none', () => {
        createLiveModuleSystem(false);
        const seen = [];
        const factory = (g, r, i, a, module, exports) => {
          seen.push(marker(exports));
        };
        moduleSystem.__d(factory, 0);
        moduleSystem.__d(factory, 1, [0]);
        moduleSystem.__d(factory, 2, null, 2);
        [0, 1, 2].forEach(moduleSystem.__r);
        expect(seen).toStrictEqual([undefined, undefined, MARKER]);
      });

      test.each([
        // As a serializer that writes no flags defines a module.
        [['esm.js'], 'esm.js'],
        [['esm.js', {0: []}], 'esm.js'],
        [[], '7'],
        [[null, 'esm.js'], '7'],
      ])(
        'throws in development for a module defined with %j after its dependencies',
        (rest, name) => {
          createLiveModuleSystem(true);
          const message =
            `Module ${name} was defined without flags. With ` +
            '`unstable_liveBindings`, the fourth argument of `__d` must be a number';
          expect(() => moduleSystem.__d(() => {}, 7, [], ...rest)).toThrow(
            message,
          );
          // Whether the module system has the module or not.
          createLiveModule(moduleSystem, 7, 'defined.js', () => {});
          expect(() => moduleSystem.__d(() => {}, 7, [], ...rest)).toThrow(
            message,
          );
        },
      );

      test.each([
        [true, {flags: 2}],
        [false, {hasError: false}],
      ])(
        'records the flags in place of hasError (live bindings: %s)',
        (liveBindings, expected) => {
          createModuleSystemFor(moduleSystem, true, '', liveBindings);
          if (liveBindings) {
            defineESModule(() => {}, 0, [], 'a.js');
          } else {
            createModule(moduleSystem, 0, 'a.js', () => {});
          }
          const record = moduleSystem.__r.getModules().get(0);
          expect(Object.keys(record).sort()).toEqual(
            [
              'dependencyMap',
              'factory',
              'hot',
              'importedAll',
              'importedDefault',
              'isInitialized',
              'publicModule',
              'verboseName',
              ...Object.keys(expected),
            ].sort(),
          );
          expect(record).toMatchObject({isInitialized: false, ...expected});
        },
      );

      test.each([
        [2, 0, [MARKER, undefined]],
        [0, 2, [undefined, MARKER]],
      ])(
        'runs a module in error with flags %d that a hot update defines with %d',
        (flags, nextFlags, expected) => {
          createLiveModuleSystem(true);
          const error = new Error('thrown while loading');
          const seen = [];
          let throws = true;
          const factory = (g, r, i, a, module, exports) => {
            module.hot.accept();
            seen.push(marker(exports));
            if (throws) {
              throw error;
            }
          };
          const getFlags = () => moduleSystem.__r.getModules().get(0).flags;
          defineWith(flags)(factory, 0, [], 'a.js');
          jest.spyOn(console, 'error').mockImplementation(() => {});
          expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);
          expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);
          expect(getFlags()).toBe(flags + 1);

          throws = false;
          defineWith(nextFlags)(factory, 0, [], 'a.js', {0: []});
          expect(seen).toStrictEqual(expected);
          expect(getFlags()).toBe(nextFlags);
        },
      );

      test('keeps a module out of error when its hot update throws', () => {
        createLiveModuleSystem(true);
        const factory = (g, r, i, a, module, exports) => {
          module.hot.accept();
          exports.a = 1;
        };
        defineESModule(factory, 0, [], 'a.js');
        const exports = moduleSystem.__r(0);

        moduleSystem.ErrorUtils = {reportFatalError: jest.fn()};
        defineESModule(
          () => {
            throw new Error('thrown while loading');
          },
          0,
          [],
          'a.js',
          {0: []},
        );
        expect(moduleSystem.ErrorUtils.reportFatalError).toHaveBeenCalled();
        expect(moduleSystem.__r(0)).toBe(exports);
        expect(moduleSystem.__r.getModules().get(0).flags).toBe(2);
      });

      test.each([[true], [false]])(
        'marks the exports of a module with the flag before it runs (dev: %s)',
        dev => {
          createLiveModuleSystem(dev);
          const seen = [];
          const factory = (g, r, i, a, module, exports) => {
            seen.push(marker(exports));
            exports.a = r(1);
          };
          defineESModule(factory, 0, [], 'esm.js');
          // Not defined again.
          defineESModule(() => seen.push('redefined'), 0, [], 'esm.js');
          createLiveModule(moduleSystem, 1, 'cjs.js', (g, r, i, a, module) => {
            seen.push(marker(module.exports));
            // While the ES module is loading.
            seen.push(marker(r(0)));
          });

          expect(Object.keys(moduleSystem.__r(0))).toEqual(['a']);
          expect(seen).toStrictEqual([MARKER, undefined, MARKER]);
          expect(moduleSystem.__r(0)).toBe(moduleSystem.__r(0));
          if (dev) {
            expect(moduleSystem.__r('esm.js')).toBe(moduleSystem.__r(0));
          }
        },
      );

      test.each([
        ['an ES module', 2, MARKER],
        ['CommonJS', 0, undefined],
      ])(
        'runs a module that threw again as %s when it was defined as one',
        (_, flags, expected) => {
          createLiveModuleSystem(true);
          const seen = [];
          const error = new Error('thrown while loading');
          let parentThrows = false;
          defineWith(flags)(
            (g, r, i, a, module, exports) => {
              seen.push(marker(exports));
              module.hot.accept();
              r(1);
              if (parentThrows) {
                throw error;
              }
            },
            0,
            [],
            'parent.js',
          );
          createLiveModule(moduleSystem, 1, 'child.js', () => {
            throw error;
          });
          jest.spyOn(console, 'error').mockImplementation(() => {});
          expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);
          expect(() => moduleSystem.__r(0)).toThrowStrictEquals(error);

          // An edit to the child runs the parent again.
          const inverseDependencies = {1: [0], 0: []};
          const editChild = () =>
            defineCommonJS(() => {}, 1, [], 'child.js', inverseDependencies);
          editChild();
          expect(seen).toStrictEqual([expected, expected]);

          // So it does after the parent throws when it runs again.
          moduleSystem.ErrorUtils = {reportFatalError: jest.fn()};
          parentThrows = true;
          editChild();
          parentThrows = false;
          editChild();
          expect(seen).toStrictEqual(new Array(4).fill(expected));
        },
      );

      test('marks a module again when a hot update runs it, as it is then defined', () => {
        createLiveModuleSystem(true);
        const seen = [];
        let parentThrows = false;
        const factory = name => (g, r, i, a, module, exports) => {
          seen.push([name, marker(exports)]);
          if (name.startsWith('parent')) {
            r(1);
            module.hot.accept();
            if (parentThrows) {
              throw new Error('thrown while loading');
            }
          }
        };
        const inverseDependencies = {1: [0], 0: []};
        defineESModule(factory('parent'), 0, [], 'parent.js');
        defineESModule(factory('esm'), 1, [], 'child.js');
        moduleSystem.__r(0);
        expect(seen).toStrictEqual([
          ['parent', MARKER],
          ['esm', MARKER],
        ]);

        // An edit to CommonJS. The parent runs again as the ES module it is.
        seen.length = 0;
        defineCommonJS(factory('cjs'), 1, [], 'child.js', inverseDependencies);
        expect(seen).toStrictEqual([
          ['cjs', undefined],
          ['parent', MARKER],
        ]);

        // An edit that throws, which keeps the module as it last ran.
        seen.length = 0;
        moduleSystem.ErrorUtils = {reportFatalError: jest.fn()};
        defineESModule(
          () => {
            throw new Error('thrown while loading');
          },
          1,
          [],
          'child.js',
          inverseDependencies,
        );
        expect(moduleSystem.ErrorUtils.reportFatalError).toHaveBeenCalled();
        expect(seen).toStrictEqual([]);

        // An edit back to an ES module, after which the parent throws.
        const edit = () =>
          defineESModule(
            factory('esm'),
            1,
            [],
            'child.js',
            inverseDependencies,
          );
        parentThrows = true;
        edit();
        parentThrows = false;
        edit();
        expect(seen).toStrictEqual([
          ['esm', MARKER],
          ['parent', MARKER],
          ['esm', MARKER],
          ['parent', MARKER],
        ]);

        // An edit to the parent, as CommonJS, runs only the parent.
        seen.length = 0;
        defineCommonJS(
          factory('parent as cjs'),
          0,
          [],
          'parent.js',
          inverseDependencies,
        );
        expect(seen).toStrictEqual([['parent as cjs', undefined]]);
      });

      test('defines a module that has not run as a hot update defines it', () => {
        createLiveModuleSystem(true);
        const seen = [];
        const factory = name => (g, r, i, a, module, exports) => {
          seen.push([name, marker(exports)]);
        };
        createLiveModule(moduleSystem, 0, 'a.js', factory('cjs'));
        defineESModule(factory('esm'), 1, [], 'b.js');
        defineESModule(factory('esm'), 0, [], 'a.js', {0: []});
        defineCommonJS(factory('cjs'), 1, [], 'b.js', {1: []});
        moduleSystem.__r(0);
        moduleSystem.__r(1);
        expect(seen).toStrictEqual([
          ['esm', MARKER],
          ['cjs', undefined],
        ]);
      });
    });
  });
});

function toThrowStrictEquals(received, expected) {
  let thrown = null;
  try {
    received();
  } catch (e) {
    thrown = {value: e};
  }
  const pass = thrown && thrown.value === expected;
  if (pass) {
    return {
      message: () =>
        `expected function not to throw ${this.utils.printExpected(
          expected,
        )} but it did`,
      pass: true,
    };
  } else {
    return {
      message: () => {
        if (thrown) {
          return `expected function to throw ${this.utils.printExpected(
            expected,
          )} but received ${this.utils.printReceived(thrown.value)}`;
        } else {
          return `expected function to throw ${this.utils.printExpected(
            expected,
          )} but it did not throw`;
        }
      },
      pass: false,
    };
  }
}

expect.extend({
  toThrowStrictEquals,
});
