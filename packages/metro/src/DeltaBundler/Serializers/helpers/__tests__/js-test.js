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

import type {Dependency} from '../../../types';

import {createPathNormalizer} from '../../../__tests__/test-utils';
import CountingSet from '../../../../lib/CountingSet';
import parseBundleOptionsFromBundleRequestUrl from '../../../../lib/parseBundleOptionsFromBundleRequestUrl';
import {MODULE_ID_PLACEHOLDER} from '../../../../lib/reservedString';
import {wrapJson} from '../../../../ModuleGraph/worker/JsFileWrapping';
import {
  inlineModuleIdReferences,
  requireESModuleImports,
  wrapModule,
} from '../js';
import {wrap as raw} from 'jest-snapshot-serializer-raw';
import createModuleIdFactory from 'metro-config/private/defaults/createModuleIdFactory';
import nullthrows from 'nullthrows';

const p = createPathNormalizer();

let myModule;

// $FlowFixMe[incompatible-variance]
expect.addSnapshotSerializer(require('jest-snapshot-serializer-raw'));

beforeEach(() => {
  myModule = {
    path: p('/root/foo.js'),
    dependencies: new Map<string, Dependency>([
      [
        'bar',
        {
          absolutePath: p('/bar.js'),
          data: {
            data: {asyncType: null, isESMImport: false, locs: [], key: 'bar'},
            name: 'bar',
          },
        },
      ],
      [
        'baz',
        {
          absolutePath: p('/baz.js'),
          data: {
            data: {asyncType: null, isESMImport: false, locs: [], key: 'baz'},
            name: 'baz',
          },
        },
      ],
    ]),
    getSource: () => Buffer.from(''),
    inverseDependencies: new CountingSet<string>(),
    output: [
      {
        data: {
          code: '__d(function() { console.log("foo") });',
          lineCount: 1,
          map: [],
        },

        type: 'js/module',
      },
    ],
  };
});

describe('wrapModule()', () => {
  test('Should wrap a module in nondev mode', () => {
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: false,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: null,
        }),
      ),
    ).toMatchInlineSnapshot(`__d(function() { console.log("foo") },0,[1,2]);`);
  });

  test('Should wrap a module in dev mode', () => {
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: true,
          includeAsyncPaths: false,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: null,
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,[1,2],"foo.js");`,
    );
  });

  test('should not wrap a script', () => {
    myModule.output[0].type = 'js/script';

    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: true,
          includeAsyncPaths: false,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: null,
        }),
      ),
    ).toMatchInlineSnapshot(`__d(function() { console.log("foo") });`);
  });

  test('should use custom createModuleId param', () => {
    // Just use a createModuleId that returns the same path.
    expect(
      wrapModule(myModule, {
        createModuleId: (path: string) => path,
        dev: false,
        includeAsyncPaths: false,
        projectRoot: p('/root'),
        serverRoot: p('/root'),
        sourceUrl: null,
      }),
    ).toBe(
      `__d(function() { console.log("foo") },${JSON.stringify(
        p('/root/foo.js'),
      )},${JSON.stringify([p('/bar.js'), p('/baz.js')])});`,
    );
  });

  test('includes the paths of async dependencies when requested', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: true,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: 'http://localhost/Main.bundle?param1=true&param2=1234',
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/../bar.js.bundle?param1=true&param2=1234&modulesOnly=true&runModule=false"}});`,
    );
  });

  test('names a virtual module by its virtual path, in its own namespace', () => {
    expect(
      raw(
        wrapModule(
          {...myModule, path: 'virtual:' + p('/root/foo.js')},
          {
            createModuleId: createModuleIdFactory(),
            dev: true,
            includeAsyncPaths: false,
            projectRoot: p('/root'),
            serverRoot: p('/root'),
            sourceUrl: null,
          },
        ),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,[1,2],"virtual:foo.js");`,
    );
  });

  test('marks the path of an async virtual dependency as virtual', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      absolutePath: 'virtual:' + p('/root/bar.js'),
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: true,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: 'http://localhost/Main.bundle?param1=true',
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/bar.js.bundle?param1=true&modulesOnly=true&runModule=false&virtual=true"}});`,
    );
  });

  test('async dependency paths respect serverRoot', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: true,
          projectRoot: p('/root'),
          serverRoot: p('/'),
          sourceUrl: 'http://localhost/Main.bundle?param1=true&param2=1234',
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/bar.js.bundle?param1=true&param2=1234&modulesOnly=true&runModule=false"}});`,
    );
  });

  test('async dependency paths keep the resolved file extension', () => {
    myModule.dependencies.set('bar', {
      absolutePath: '/root/node_modules/bar/dist/index.cjs',
      data: {
        data: {asyncType: 'async', isESMImport: false, locs: [], key: 'bar'},
        name: 'bar',
      },
    });
    const sourceUrl = 'http://localhost/Main.bundle?platform=ios';
    const wrapped = wrapModule(myModule, {
      createModuleId: createModuleIdFactory(),
      dev: false,
      includeAsyncPaths: true,
      projectRoot: '/root',
      serverRoot: '/root',
      sourceUrl,
    });
    expect(raw(wrapped)).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/node_modules/bar/dist/index.cjs.bundle?platform=ios&modulesOnly=true&runModule=false"}});`,
    );

    // The server must resolve the chunk URL back to the same file, not to a
    // sibling such as `index.js` found through `sourceExts`.
    const asyncPath = nullthrows(wrapped.match(/"paths":\{"1":"([^"]+)"/))[1];
    expect(
      parseBundleOptionsFromBundleRequestUrl(
        'http://localhost' + asyncPath,
        new Set(['ios']),
      ).entryFile,
    ).toBe('./node_modules/bar/dist/index.cjs');
  });

  test('async bundle paths carry the platform of the bundle', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      absolutePath: p('/root/bar.ios.js'),
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    const wrapped = wrapModule(myModule, {
      createModuleId: createModuleIdFactory(),
      dev: false,
      includeAsyncPaths: true,
      platform: 'ios',
      projectRoot: p('/root'),
      serverRoot: p('/root'),
      sourceUrl: 'http://localhost/Main.ios.bundle?param1=true',
    });
    expect(raw(wrapped)).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/bar.ios.js.bundle?param1=true&platform=ios&modulesOnly=true&runModule=false"}});`,
    );

    // The platform can't be inferred from the chunk's file name, so it must be
    // in the query string.
    const asyncPath = nullthrows(wrapped.match(/"paths":\{"1":"([^"]+)"/))[1];
    expect(
      parseBundleOptionsFromBundleRequestUrl(
        'http://localhost' + asyncPath,
        new Set(['ios']),
      ).platform,
    ).toBe('ios');
  });

  test('async bundle paths override modulesOnly and runModule', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: true,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl:
            'http://localhost/Main.bundle?modulesOnly=false&runModule=true',
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":"/../bar.js.bundle?modulesOnly=true&runModule=false"}});`,
    );
  });

  test('unstable_getAsyncDependencyPath overrides the default `.bundle?` URL', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    const seenPaths: Array<string> = [];
    const output = wrapModule(myModule, {
      createModuleId: createModuleIdFactory(),
      dev: false,
      includeAsyncPaths: true,
      projectRoot: p('/root'),
      serverRoot: p('/root'),
      // Deliberately null: proves the hook does NOT require sourceUrl (the
      // default's invariant is skipped when the hook is provided).
      sourceUrl: null,
      unstable_getAsyncDependencyPath: dependency => {
        seenPaths.push(dependency.absolutePath);
        return {
          displayName: 'bar',
          mobileConfig: null,
          segmentIDs: [42],
        };
      },
    });
    // Hook invoked once, with the async dep only (sync dep 'baz' is skipped).
    expect(seenPaths).toEqual([p('/bar.js')]);
    expect(raw(output)).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{"1":{"displayName":"bar","mobileConfig":null,"segmentIDs":[42]}}});`,
    );
  });

  test('unstable_getAsyncDependencyPath omits nullish paths', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      raw(
        wrapModule(myModule, {
          createModuleId: createModuleIdFactory(),
          dev: false,
          includeAsyncPaths: true,
          projectRoot: p('/root'),
          serverRoot: p('/root'),
          sourceUrl: null,
          unstable_getAsyncDependencyPath: () => null,
        }),
      ),
    ).toMatchInlineSnapshot(
      `__d(function() { console.log("foo") },0,{"0":1,"1":2,"paths":{}});`,
    );
  });
});

describe('wrapModule() with inlined module ids', () => {
  const NAME = 'DEPENDENCY_MAP';
  const ref = (i: number) => `${NAME}[${i}]`;
  const baseInlineOptions = {
    dev: false,
    includeAsyncPaths: false,
    projectRoot: p('/root'),
    serverRoot: p('/root'),
    sourceUrl: null,
    dependencyMapReservedName: NAME,
    unstable_inlineDependencyMap: true,
  };

  beforeEach(() => {
    // foo=0 (self), bar=1, baz=2 with a fresh sequential id factory.
    myModule.output[0].data.code = `__d(function(g,r,i,a,m,e,${NAME}){r(${ref(
      0,
    )});r(${ref(1)})});`;
  });

  test('inlines sync ids and drops the dependency-map array', () => {
    expect(
      wrapModule(myModule, {
        ...baseInlineOptions,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d(function(g,r,i,a,m,e,${NAME}){r(${'1'.padEnd(
        ref(0).length,
      )});r(${'2'.padEnd(ref(1).length)})},0);`,
    );
  });

  test('keeps a placeholder slot before the verbose name in dev', () => {
    expect(
      wrapModule(myModule, {
        ...baseInlineOptions,
        dev: true,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d(function(g,r,i,a,m,e,${NAME}){r(${'1'.padEnd(
        ref(0).length,
      )});r(${'2'.padEnd(ref(1).length)})},0,null,"foo.js");`,
    );
  });

  test('passes a paths object (not the id array) for async dependencies', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    expect(
      wrapModule(myModule, {
        ...baseInlineOptions,
        includeAsyncPaths: true,
        sourceUrl: 'http://localhost/Main.bundle?param1=true',
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d(function(g,r,i,a,m,e,${NAME}){r(${'1'.padEnd(
        ref(0).length,
      )});r(${'2'.padEnd(ref(1).length)})},0,` +
        `{"paths":{"1":"/../bar.js.bundle?param1=true&modulesOnly=true&runModule=false"}});`,
    );
  });

  test('does not inline when the flag is off, even with a reserved name', () => {
    expect(
      wrapModule(myModule, {
        ...baseInlineOptions,
        unstable_inlineDependencyMap: false,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d(function(g,r,i,a,m,e,${NAME}){r(${ref(0)});r(${ref(1)})},0,[1,2]);`,
    );
  });
});

describe('wrapModule() with unstable_liveBindings', () => {
  const NAME = 'DEPENDENCY_MAP';
  const baseOptions = {
    includeAsyncPaths: false,
    projectRoot: p('/root'),
    serverRoot: p('/root'),
    sourceUrl: null,
    unstable_liveBindings: true,
  };
  const inlineOptions = {
    dependencyMapReservedName: NAME,
    unstable_inlineDependencyMap: true,
  };

  test.each([
    // In development the flags are always written, before the name.
    [{dev: true}, {isMarked: true}, '0,[1,2],2,"foo.js"'],
    [
      {dev: true},
      {isMarked: true, exportsOwnValues: true},
      '0,[1,2],6,"foo.js"',
    ],
    [{dev: true}, {isMarked: false}, '0,[1,2],0,"foo.js"'],
    [
      {dev: true},
      {isMarked: true, hasDependencies: false},
      '0,null,2,"foo.js"',
    ],
    [{dev: true, ...inlineOptions}, {isMarked: true}, '0,null,2,"foo.js"'],
    [{dev: true, ...inlineOptions}, {isMarked: false}, '0,null,0,"foo.js"'],
    // In production they are left out when they are 0.
    [{dev: false}, {isMarked: true}, '0,[1,2],2'],
    [{dev: false}, {isMarked: true, exportsOwnValues: true}, '0,[1,2],6'],
    [{dev: false}, {isMarked: true, mayReassignExports: true}, '0,[1,2],10'],
    [{dev: false}, {isMarked: false}, '0,[1,2]'],
    [{dev: false}, {isMarked: true, hasDependencies: false}, '0,null,2'],
    [{dev: false}, {isMarked: false, hasDependencies: false}, '0'],
    [{dev: false, ...inlineOptions}, {isMarked: true}, '0,null,2'],
    [{dev: false, ...inlineOptions}, {isMarked: false}, '0'],
    // Without the option, a module that was transformed with live bindings
    // keeps its flags, and flags of 0 are not written.
    [
      {dev: true, unstable_liveBindings: undefined},
      {isMarked: true},
      '0,[1,2],2,"foo.js"',
    ],
    [
      {dev: true, unstable_liveBindings: undefined},
      {isMarked: false},
      '0,[1,2],"foo.js"',
    ],
    [
      {dev: false, unstable_liveBindings: undefined},
      {isMarked: true},
      '0,[1,2],2',
    ],
    [
      {dev: false, unstable_liveBindings: undefined},
      {isMarked: false},
      '0,[1,2]',
    ],
  ])(
    'with %j, defines a module that has %j with %s',
    (
      options,
      {
        isMarked,
        exportsOwnValues = false,
        mayReassignExports = false,
        hasDependencies = true,
      },
      expected,
    ) => {
      const factory = `function(g,r,i,a,m,e,${NAME}){}`;
      const {data} = myModule.output[0];
      data.code = `__d(${factory});`;
      if (isMarked) {
        // $FlowFixMe[prop-missing] Set by the transform worker.
        data.unstable_isMarkedByModuleSystem = true;
      }
      if (exportsOwnValues) {
        // $FlowFixMe[prop-missing] Set by the transform worker.
        data.unstable_exportsOwnValues = true;
      }
      if (mayReassignExports) {
        // $FlowFixMe[prop-missing] Set by the transform worker.
        data.unstable_mayReassignExports = true;
      }
      if (!hasDependencies) {
        myModule.dependencies.clear();
      }
      expect(
        wrapModule(myModule, {
          ...baseOptions,
          ...options,
          createModuleId: createModuleIdFactory(),
        }),
      ).toBe(`__d(${factory},${expected});`);
    },
  );

  test('writes the flags after a paths object', () => {
    const dep = nullthrows(myModule.dependencies.get('bar'));
    myModule.dependencies.set('bar', {
      ...dep,
      data: {...dep.data, data: {...dep.data.data, asyncType: 'async'}},
    });
    // $FlowFixMe[prop-missing] Set by the transform worker.
    myModule.output[0].data.unstable_isMarkedByModuleSystem = true;
    myModule.output[0].data.code = `__d(function(g,r,i,a,m,e,${NAME}){});`;
    expect(
      wrapModule(myModule, {
        ...baseOptions,
        ...inlineOptions,
        dev: false,
        includeAsyncPaths: true,
        sourceUrl: 'http://localhost/Main.bundle',
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d(function(g,r,i,a,m,e,${NAME}){},0,` +
        '{"paths":{"1":"/../bar.js.bundle?modulesOnly=true&runModule=false"}},2);',
    );
  });
});

describe('wrapModule() with a Static Hermes module factory', () => {
  const baseOptions = {
    dev: false,
    includeAsyncPaths: false,
    projectRoot: p('/root'),
    serverRoot: p('/root'),
    sourceUrl: null,
  };
  const pad = (id: number | string) =>
    JSON.stringify(id).padEnd(MODULE_ID_PLACEHOLDER.length);

  beforeEach(() => {
    myModule.output[0].data.code = `__d($SHBuiltin.moduleFactory(${MODULE_ID_PLACEHOLDER}, function(g,r,i,a,m,e,d){r(d[0]);r(d[1])}));`;
  });

  test('fills in the module ID, padded to the placeholder length', () => {
    expect(
      wrapModule(myModule, {
        ...baseOptions,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `__d($SHBuiltin.moduleFactory(${pad(0)}, function(g,r,i,a,m,e,d){r(d[0]);r(d[1])}),0,[1,2]);`,
    );
  });

  test('fills in the module ID and inlines dependency IDs', () => {
    const NAME = 'DEPENDENCY_MAP';
    myModule.output[0].data.code = `__d($SHBuiltin.moduleFactory(${MODULE_ID_PLACEHOLDER}, function(g,r,i,a,m,e,${NAME}){r(${NAME}[0]);r(${NAME}[1])}));`;
    expect(
      wrapModule(myModule, {
        ...baseOptions,
        createModuleId: createModuleIdFactory(),
        dependencyMapReservedName: NAME,
        unstable_inlineDependencyMap: true,
      }),
    ).toBe(
      `__d($SHBuiltin.moduleFactory(${pad(0)}, function(g,r,i,a,m,e,${NAME}){r(${'1'.padEnd(
        `${NAME}[0]`.length,
      )});r(${'2'.padEnd(`${NAME}[1]`.length)})}),0);`,
    );
  });

  test('fills in the module ID of a wrapped JSON module', () => {
    myModule.dependencies.clear();
    myModule.output[0].data.code = wrapJson('{"a": 1}', '', true);
    const code = wrapModule(myModule, {
      ...baseOptions,
      createModuleId: createModuleIdFactory(),
    });
    expect(code).not.toContain(MODULE_ID_PLACEHOLDER);
    expect(code.startsWith(`__d($SHBuiltin.moduleFactory(${pad(0)}, `)).toBe(
      true,
    );
    expect(code.length).toBe(myModule.output[0].data.code.length + ',0'.length);
  });

  test('throws when the module ID is longer than the placeholder', () => {
    expect(() =>
      wrapModule(myModule, {
        ...baseOptions,
        createModuleId: () => 10 ** MODULE_ID_PLACEHOLDER.length,
      }),
    ).toThrow(`is longer than ${MODULE_ID_PLACEHOLDER}`);
  });
});

describe('inlineModuleIdReferences()', () => {
  const NAME = 'DEP_MAP_RESERVED_NAME';
  const ref = (i: number) => `${NAME}[${i}]`;

  test('returns code unchanged when there are no dependencies', () => {
    const code = ref(0);
    expect(inlineModuleIdReferences(code, NAME, [])).toBe(code);
  });

  test('replaces dependency-map references with resolved ids', () => {
    const code = `require(${ref(0)}); require(${ref(1)});`;
    const inlined = inlineModuleIdReferences(code, NAME, [7, 42]);
    expect(inlined).toBe(
      `require(${'7'.padEnd(ref(0).length)}); ` +
        `require(${'42'.padEnd(ref(1).length)});`,
    );
    expect(inlined.length).toBe(code.length);
  });

  test('right-pads ids to preserve byte offsets / source-map columns', () => {
    const code = `x=${ref(0)};y=1;`;
    const inlined = inlineModuleIdReferences(code, NAME, [3]);
    expect(inlined.length).toBe(code.length);
    expect(inlined).toBe(`x=${'3'.padEnd(ref(0).length)};y=1;`);
    // Everything after the reference keeps its original column.
    expect(inlined.indexOf('y=1;')).toBe(code.indexOf('y=1;'));
  });

  test('tolerates embedded tabs and spaces inside the reference', () => {
    const code = `${NAME}\t[ 1 ]`;
    const inlined = inlineModuleIdReferences(code, NAME, [0, 5]);
    expect(inlined).toBe('5'.padEnd(code.length));
    expect(inlined.length).toBe(code.length);
  });

  test('throws when a resolved id is wider than the available space', () => {
    // Short reserved name so the resolved id cannot fit in the reference width.
    expect(() => inlineModuleIdReferences('D[0]', 'D', [12345])).toThrow(
      "Module ID doesn't fit in available space; add 1 more characters to " +
        "'dependencyMapReservedName'.",
    );
  });

  test('throws when the reserved name is absent but deps exist', () => {
    expect(() =>
      inlineModuleIdReferences('require(someOtherName[0]);', NAME, [1]),
    ).toThrow(
      'Module has dependencies but does not use the preconfigured dependency ' +
        "map name 'DEP_MAP_RESERVED_NAME'",
    );
  });

  test('ignores a missing reserved name when told to', () => {
    const code = 'require(someOtherName[0]);';
    expect(
      inlineModuleIdReferences(code, NAME, [1], {
        ignoreMissingDependencyMapReference: true,
      }),
    ).toBe(code);
  });
});

describe('requireESModuleImports()', () => {
  const IMPORT = '_$$_IMPORT_DEFAULT';
  const IMPORT_ALL = '_$$_IMPORT_ALL';
  const inline = (code: string) =>
    requireESModuleImports(
      code,
      [IMPORT, IMPORT_ALL],
      '_$$_DEPMAP',
      index => index === 0,
    );

  test('rewrites the imports of ES modules, keeping each token in place', () => {
    const code = (first: string, firstAll: string) =>
      `f(${first}(_$$_DEPMAP[0]).default,${IMPORT}(_$$_DEPMAP[1]),${firstAll} ( _$$_DEPMAP[ 0 ] ).x,${IMPORT_ALL}(_$$_DEPMAP[1]))`;
    expect(inline(code(IMPORT, IMPORT_ALL))).toBe(
      code(
        'require'.padEnd(IMPORT.length),
        'require'.padEnd(IMPORT_ALL.length),
      ),
    );
  });

  test.each([
    ['a call with another argument', `${IMPORT}(_$$_DEPMAP[0],"m")`],
    ['a call with another object', `${IMPORT}(other[0])`],
  ])('leaves %s alone', (_, call) => {
    expect(inline(call)).toBe(call);
  });
});

describe('wrapModule() with default imports of ES modules', () => {
  const NAME = '_$$_DEPMAP';
  const HEADER = `__d(function (global, require, _$$_IMPORT_DEFAULT, _$$_IMPORT_ALL, module, exports, ${NAME}, _$$_LINK_EXPORTS) {`;
  const CODE = `${HEADER}f(_$$_IMPORT_DEFAULT(${NAME}[0]).default, _$$_IMPORT_DEFAULT(${NAME}[1]).default)});`;
  const id = (moduleId: ?number) =>
    String(moduleId).padEnd(`${NAME}[0]`.length);
  const baseOptions = {
    dependencyMapReservedName: NAME,
    dev: false,
    includeAsyncPaths: false,
    projectRoot: p('/root'),
    serverRoot: p('/root'),
    sourceUrl: null,
    unstable_inlineDependencyMap: true,
    unstable_isKnownESModule: (absolutePath: string) =>
      absolutePath === p('/bar.js'),
  };

  const CALL_NAMES = ['_$$_IMPORT_DEFAULT'];
  const moduleWithCalls = (
    unstable_liveImportCallNames?: ReadonlyArray<string>,
  ) => ({
    ...myModule,
    output: [
      {
        data: {
          code: CODE,
          lineCount: 1,
          map: [],
          unstable_liveImportCallNames,
        },
        type: 'js/module',
      },
    ],
  });

  test('requires the dependencies known to be ES modules by literal module ID', () => {
    expect(
      wrapModule(moduleWithCalls(CALL_NAMES), {
        ...baseOptions,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `${HEADER}f(require           (${id(1)}).default, _$$_IMPORT_DEFAULT(${id(2)}).default)},0);`,
    );
  });

  test.each([
    [
      'without inlined module IDs',
      {unstable_inlineDependencyMap: false},
      CODE.slice(0, -2) + ',0,[1,2]);',
    ],
    [
      'without unstable_isKnownESModule',
      {unstable_isKnownESModule: undefined},
      `${HEADER}f(_$$_IMPORT_DEFAULT(${id(1)}).default, _$$_IMPORT_DEFAULT(${id(2)}).default)},0);`,
    ],
  ])('keeps the helper %s', (_, options, expected) => {
    expect(
      wrapModule(moduleWithCalls(CALL_NAMES), {
        ...baseOptions,
        ...options,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(expected);
  });

  test('keeps the helper for a dependency that is not resolved', () => {
    const module = moduleWithCalls(CALL_NAMES);
    expect(
      wrapModule(
        {
          ...module,
          dependencies: new Map([
            ['bar', {data: nullthrows(module.dependencies.get('bar')).data}],
            ['baz', nullthrows(module.dependencies.get('baz'))],
          ]),
        },
        {
          ...baseOptions,
          createModuleId: createModuleIdFactory(),
          unstable_isKnownESModule: () => true,
        },
      ),
    ).toBe(
      `${HEADER}f(_$$_IMPORT_DEFAULT(${id(null)}).default, require           (${id(1)}).default)},0);`,
    );
  });

  test('keeps the helper when the transformer names no call', () => {
    expect(
      wrapModule(moduleWithCalls(), {
        ...baseOptions,
        createModuleId: createModuleIdFactory(),
      }),
    ).toBe(
      `${HEADER}f(_$$_IMPORT_DEFAULT(${id(1)}).default, _$$_IMPORT_DEFAULT(${id(2)}).default)},0);`,
    );
  });
});
