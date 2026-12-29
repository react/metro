/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

'use strict';

declare module '@babel/code-frame' {
  // Lines and columns are both 1-based.
  declare export type Location = Readonly<{
    start: Readonly<{line: number, column?: ?number}>,
    end?: ?Readonly<{line: number, column?: ?number}>,
  }>;

  declare export type Options = Readonly<{
    highlightCode?: boolean,
    forceColor?: boolean,
    linesAbove?: number,
    linesBelow?: number,
    message?: string,
    startLine?: number,
  }>;

  declare export function codeFrameColumns(
    rawLines: string,
    location: Location,
    options?: Options,
  ): string;

  declare export function highlight(
    code: string,
    options?: Readonly<{forceColor?: boolean}>,
  ): string;
}
