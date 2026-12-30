/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 */

declare module 'throat' {
  declare type Throat = {
    <TResult, TFn extends (...args: Array<any>) => Promise<TResult>>(
      size: number,
      fn: TFn,
    ): TFn,
    <TResult, TFn extends (...args: Array<any>) => Promise<TResult>>(
      fn: TFn,
      size: number,
    ): TFn,
    (size: number): <TResult>(fn: () => Promise<TResult>) => Promise<TResult>,
  };

  declare module.exports: Throat;
}
