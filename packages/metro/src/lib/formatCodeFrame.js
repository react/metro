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

import {codeFrameColumns} from '@babel/code-frame';

export type CodeFramePosition = Readonly<{
  line: number,
  // Omit to mark the whole line.
  column?: ?number,
}>;

export type CodeFrameLocation = Readonly<{
  start: CodeFramePosition,
  end?: ?CodeFramePosition,
}>;

export type CodeFrameOptions = Readonly<{
  forceColor?: boolean,
  highlightCode?: boolean,
  linesAbove?: number,
  linesBelow?: number,
  message?: string,
}>;

/**
 * Renders a code frame for a location given in Metro's convention, i.e.
 * 1-based lines and 0-based columns, as in Babel AST locations.
 *
 * `@babel/code-frame` 7 takes 1-based columns, so they are converted here and
 * nowhere else.
 */
export default function formatCodeFrame(
  source: string,
  loc: CodeFrameLocation,
  options?: CodeFrameOptions,
): string {
  return codeFrameColumns(
    source,
    {
      start: toCodeFramePosition(loc.start),
      end: loc.end != null ? toCodeFramePosition(loc.end) : undefined,
    },
    options,
  );
}

function toCodeFramePosition(pos: CodeFramePosition): CodeFramePosition {
  return {
    line: pos.line,
    column: pos.column != null ? pos.column + 1 : undefined,
  };
}
