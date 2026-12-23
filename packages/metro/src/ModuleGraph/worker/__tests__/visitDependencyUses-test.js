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

import type {IRFile} from '../visitDependencyUses';

import collectDependencies from '../collectDependencies';
import * as JsFileWrapping from '../JsFileWrapping';
import visitDependencyUses from '../visitDependencyUses';
import {parse} from '@babel/parser';

function fileFromCode(
  code: string,
  {
    liveBindings = false,
    staticHermesModuleFactory,
  }: {liveBindings?: boolean, staticHermesModuleFactory: boolean},
): IRFile {
  const {ast, dependencies, dependencyMapName} = collectDependencies(
    parse(code, {sourceType: 'unambiguous'}),
    {
      asyncRequireModulePath: 'asyncRequire',
      dynamicRequires: 'reject',
      inlineableCalls: ['_$$_IMPORT_DEFAULT', '_$$_IMPORT_ALL'],
      keepRequireNames: true,
      linkExports: liveBindings === true ? '_$$_LINK_EXPORTS' : null,
      allowOptionalDependencies: false,
      dependencyMapName: null,
      unstable_allowRequireContext: false,
    },
  );
  const {ast: wrappedAst} = JsFileWrapping.wrapModule(
    ast,
    '_$$_IMPORT_DEFAULT',
    '_$$_IMPORT_ALL',
    dependencyMapName,
    '',
    {
      linkExportsName: liveBindings === true ? '_$$_LINK_EXPORTS' : undefined,
      unstable_useStaticHermesModuleFactory: staticHermesModuleFactory,
    },
  );
  return {
    ast: wrappedAst,
    dependencies,
    sourceCode: code,
    globalPrefix: '',
    liveBindings,
  };
}

describe.each([false, true])(
  'with unstable_useStaticHermesModuleFactory: %s',
  staticHermesModuleFactory => {
    test('visits a call to a dependency', () => {
      const visitors = {
        visitCall: jest.fn(),
        visitOther: jest.fn(),
        visitNonAnalyzableRequire: jest.fn(),
      };
      visitDependencyUses(
        fileFromCode(`require('foo')();`, {staticHermesModuleFactory}),
        visitors,
      );
      expect(visitors.visitCall).toHaveBeenCalledTimes(1);
      expect(visitors.visitCall.mock.calls[0][1].name).toBe('foo');
      expect(visitors.visitOther).not.toHaveBeenCalled();
      expect(visitors.visitNonAnalyzableRequire).not.toHaveBeenCalled();
    });

    test('visits any other use of a dependency', () => {
      const visitors = {
        visitCall: jest.fn(),
        visitOther: jest.fn(),
        visitNonAnalyzableRequire: jest.fn(),
      };
      visitDependencyUses(
        fileFromCode(`const foo = require('foo'); foo.bar();`, {
          staticHermesModuleFactory,
        }),
        visitors,
      );
      expect(visitors.visitOther).toHaveBeenCalledTimes(1);
      expect(visitors.visitNonAnalyzableRequire).not.toHaveBeenCalled();
    });

    test('visits a call to a default import', () => {
      const visitors = {
        visitCall: jest.fn(),
        visitOther: jest.fn(),
        visitNonAnalyzableRequire: jest.fn(),
      };
      visitDependencyUses(
        fileFromCode(`_$$_IMPORT_DEFAULT('foo')();`, {
          staticHermesModuleFactory,
        }),
        visitors,
      );
      expect(visitors.visitCall).toHaveBeenCalledTimes(1);
      expect(visitors.visitOther).not.toHaveBeenCalled();
    });

    describe('with live bindings', () => {
      test.each([
        [`(0, _$$_IMPORT_DEFAULT('foo').default)();`],
        [`const _foo = _$$_IMPORT_DEFAULT('foo'); (0, _foo.default)();`],
        [
          `const _foo = _$$_IMPORT_DEFAULT('foo'); const g = _foo.default; g();`,
        ],
      ])('visits a call to a default import: %s', code => {
        const visitors = {
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(code, {liveBindings: true, staticHermesModuleFactory}),
          visitors,
        );
        expect(visitors.visitCall).toHaveBeenCalledTimes(1);
        expect(visitors.visitCall.mock.calls[0][1].name).toBe('foo');
        expect(visitors.visitOther).not.toHaveBeenCalled();
        expect(visitors.visitNonAnalyzableRequire).not.toHaveBeenCalled();
      });

      test.each([
        [
          `_$$_IMPORT_DEFAULT('foo').default.bar();`,
          `_$$_IMPORT_DEFAULT(_dependencyMap[0], "foo").default`,
        ],
        [
          `_$$_IMPORT_DEFAULT('foo')();`,
          `_$$_IMPORT_DEFAULT(_dependencyMap[0], "foo")`,
        ],
        [
          `_$$_IMPORT_DEFAULT('foo').other();`,
          `_$$_IMPORT_DEFAULT(_dependencyMap[0], "foo")`,
        ],
        [
          `(_$$_IMPORT_DEFAULT('foo').default, 0)();`,
          `_$$_IMPORT_DEFAULT(_dependencyMap[0], "foo").default`,
        ],
      ])('visits any other use of a default import: %s', (code, use) => {
        const visitors = {
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(code, {liveBindings: true, staticHermesModuleFactory}),
          visitors,
        );
        expect(visitors.visitCall).not.toHaveBeenCalled();
        expect(visitors.visitNonAnalyzableRequire).not.toHaveBeenCalled();
        expect(visitors.visitOther).toHaveBeenCalledTimes(1);
        expect(visitors.visitOther.mock.calls[0][0].toString()).toBe(use);
      });

      test('visits a re-export from a dependency as any other use', () => {
        const visitors = {
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(
            `_$$_LINK_EXPORTS('foo', exports, ["D"], ["default"]);`,
            {
              liveBindings: true,
              staticHermesModuleFactory,
            },
          ),
          visitors,
        );
        expect(visitors.visitCall).not.toHaveBeenCalled();
        expect(visitors.visitNonAnalyzableRequire).not.toHaveBeenCalled();
        expect(visitors.visitOther).toHaveBeenCalledTimes(1);
        expect(visitors.visitOther.mock.calls[0][0].toString()).toBe(
          `_$$_LINK_EXPORTS(_dependencyMap[0], exports, ["D"], ["default"], "foo")`,
        );
      });

      test('visits only the re-exports from dependencies that pass the filter', () => {
        const visitors = {
          dependencyFilter: (dep: {readonly name: string, ...}) =>
            dep.name === 'bar',
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(
            `_$$_LINK_EXPORTS('foo', exports); _$$_LINK_EXPORTS('bar', exports);`,
            {liveBindings: true, staticHermesModuleFactory},
          ),
          visitors,
        );
        expect(visitors.visitOther).toHaveBeenCalledTimes(1);
        expect(visitors.visitOther.mock.calls[0][1].name).toBe('bar');
      });

      test('reports any other use of the re-export function', () => {
        const visitors = {
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(`require('foo'); const f = _$$_LINK_EXPORTS;`, {
            liveBindings: true,
            staticHermesModuleFactory,
          }),
          visitors,
        );
        expect(visitors.visitNonAnalyzableRequire).toHaveBeenCalledTimes(1);
      });

      test('visits a call to a required dependency', () => {
        const visitors = {
          visitCall: jest.fn(),
          visitOther: jest.fn(),
          visitNonAnalyzableRequire: jest.fn(),
        };
        visitDependencyUses(
          fileFromCode(`require('foo')();`, {
            liveBindings: true,
            staticHermesModuleFactory,
          }),
          visitors,
        );
        expect(visitors.visitCall).toHaveBeenCalledTimes(1);
        expect(visitors.visitOther).not.toHaveBeenCalled();
      });
    });
  },
);
