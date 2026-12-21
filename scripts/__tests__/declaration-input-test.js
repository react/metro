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
  emitTypeScriptDefinitionsForJsDocFiles,
  expandFlowCommentTypes,
  hasCheckJsDocDirective,
} from '../generateTypeScriptDefinitions';
import {translateFlowToFlowDef} from 'flow-api-translator';
import path from 'node:path';

test('declaration input removes an executable hashbang without moving lines', () => {
  const source =
    '#!/usr/bin/env node\r\n/** @flow */\r\nexport const value: string = "ok";';
  expect(expandFlowCommentTypes(source)).toBe(
    '\r\n/** @flow */\r\nexport const value: string = "ok";',
  );
});

test('preserves hashbang text in ordinary strings', () => {
  const source = 'export const value: string = "#!/usr/bin/env node";';
  expect(expandFlowCommentTypes(source)).toBe(source);
});

test('expands comment types after removing a hashbang', () => {
  const source = '#!/usr/bin/env node\nconst value /*: string */ = "ok";';
  expect(expandFlowCommentTypes(source)).toBe(
    '\nconst value : string  = "ok";',
  );
});

test('translates a typed CLI into declarations with the published parser', async () => {
  const source =
    '#!/usr/bin/env node\n/** @flow */\nexport const value: string = "ok";';
  const result = await translateFlowToFlowDef(
    expandFlowCommentTypes(source),
    {},
    {},
  );
  expect(result).not.toContain('#!');
  expect(result).toContain('value: string');
});

test('hasCheckJsDocDirective detects @check-jsdoc only in leading comments', () => {
  expect(
    hasCheckJsDocDirective(
      '/**\n * @check-jsdoc\n * @flow strict\n */\nconst x = 1;',
    ),
  ).toBe(true);
  expect(
    hasCheckJsDocDirective(
      '#!/usr/bin/env node\n// @check-jsdoc\nconst x = 1;',
    ),
  ).toBe(true);
  expect(
    hasCheckJsDocDirective("'use strict';\n/**@check-jsdoc*/\nconst x = 1;"),
  ).toBe(true);
  expect(
    hasCheckJsDocDirective('/** @flow @check-jsdoc-disabled */\nconst x = 1;'),
  ).toBe(false);
  expect(
    hasCheckJsDocDirective(
      '/** @flow */\nconst note = "@check-jsdoc";\n// @check-jsdoc\n',
    ),
  ).toBe(false);
});

test('emits typed .d.ts from @check-jsdoc JSDoc annotations via TypeScript', () => {
  const workspaceRoot = path.resolve(__dirname, '../..');
  const flowTypesDts = path.join(
    workspaceRoot,
    'packages/metro-file-map/types/flow-types.d.ts',
  );
  const {emitted, diagnostics} = emitTypeScriptDefinitionsForJsDocFiles(
    [
      {
        jsFile: 'packages/metro-file-map/src/__synthetic_worker__.js',
        sourceFile: 'packages/metro-file-map/src/__synthetic_worker__.js',
        source: [
          '/** @check-jsdoc @flow strict */',
          "'use strict';",
          "/** @typedef {import('./flow-types').MyIface} MyIface */",
          '/** @implements {MyIface} */',
          'class DemoWorker {',
          '  constructor(/** @type {Readonly<{flag: boolean}>} */ {flag}) { this.flag = flag; }',
          '  /** @type {(x: string) => number} */',
          '  run(x) { return x.length; }',
          '}',
          'module.exports = DemoWorker;',
        ].join('\n'),
      },
    ],
    new Map([
      [flowTypesDts, 'export interface MyIface { run(x: string): number; }\n'],
    ]),
  );

  expect(diagnostics).toEqual([]);
  const dts = emitted.get(
    'packages/metro-file-map/src/__synthetic_worker__.js',
  );
  expect(dts).toBeDefined();
  expect(dts).toContain('declare class DemoWorker implements MyIface');
  expect(dts).toContain('constructor({ flag }: Readonly<{');
  expect(dts).toContain('run(x: string): number;');
  expect(dts).toContain('export = DemoWorker;');
});
