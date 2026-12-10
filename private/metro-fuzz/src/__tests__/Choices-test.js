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

import Choices from '../Choices';

describe('Choices', () => {
  test('running out of bytes gives the simplest choices', () => {
    const c = new Choices(new Uint8Array(0));
    expect(c.int(100)).toBe(0);
    expect(c.chance(0.99)).toBe(false);
    expect(c.pick(['first', 'second'])).toBe('first');
    expect(c.list(10, 0.99, () => c.int(5))).toEqual([]);
    expect(c.position()).toBe(4);
  });

  test('the same bytes make the same choices', () => {
    const bytes = new Uint8Array([200, 7, 255, 1, 2, 3, 250, 9, 0, 255, 4]);
    const draw = (c: Choices) => [
      c.int(1000),
      c.chance(0.5),
      c.weighted([
        [1, 'a'],
        [3, 'b'],
      ]),
      c.list(3, 0.9, () => c.int(10)),
    ];
    expect(draw(new Choices(bytes))).toEqual(draw(new Choices(bytes)));
  });

  test('records the bytes each list element drew from', () => {
    // Two elements, each drawing one byte, then a zero byte ends the list.
    const c = new Choices(new Uint8Array([255, 5, 255, 6, 0]));
    expect(c.list(5, 0.5, () => c.int(256))).toEqual([5, 6]);
    expect(c.spans).toEqual([
      {start: 0, end: 2},
      {start: 2, end: 4},
    ]);
  });
});
