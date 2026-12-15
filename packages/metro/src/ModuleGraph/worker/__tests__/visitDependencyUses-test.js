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
  {staticHermesModuleFactory}: {staticHermesModuleFactory: boolean},
): IRFile {
  const {ast, dependencies, dependencyMapName} = collectDependencies(
    parse(code, {sourceType: 'unambiguous'}),
    {
      asyncRequireModulePath: 'asyncRequire',
      dynamicRequires: 'reject',
      inlineableCalls: [],
      keepRequireNames: true,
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
    {unstable_useStaticHermesModuleFactory: staticHermesModuleFactory},
  );
  return {ast: wrappedAst, dependencies, sourceCode: code, globalPrefix: ''};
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
  },
);
