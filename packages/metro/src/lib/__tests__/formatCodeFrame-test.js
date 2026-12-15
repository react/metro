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

import formatCodeFrame from '../formatCodeFrame';

const source = 'const a = 1;\nconst b = 2;\n';

describe('formatCodeFrame', () => {
  test('marks the character at a 0-based column', () => {
    expect(formatCodeFrame(source, {start: {line: 2, column: 6}}))
      .toMatchInlineSnapshot(`
      "  1 | const a = 1;
      > 2 | const b = 2;
          |       ^
        3 |"
    `);
  });

  test('marks a range up to a 0-based end column', () => {
    expect(
      formatCodeFrame(source, {
        start: {line: 1, column: 0},
        end: {line: 1, column: 5},
      }),
    ).toMatchInlineSnapshot(`
      "> 1 | const a = 1;
          | ^^^^^
        2 | const b = 2;
        3 |"
    `);
  });

  test('marks no column without one', () => {
    expect(formatCodeFrame(source, {start: {line: 1}})).toMatchInlineSnapshot(`
      "> 1 | const a = 1;
        2 | const b = 2;
        3 |"
    `);
  });
});
