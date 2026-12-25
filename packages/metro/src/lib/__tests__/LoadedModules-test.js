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

import LoadedModules from '../LoadedModules';

test('a key covers its own modules and those of its parents', () => {
  const loadedModules = new LoadedModules();
  const main = loadedModules.add([0, 1, 2], null);
  const chunk = loadedModules.add([3], main);
  const nested = loadedModules.add([4], chunk);

  expect([0, 1, 2, 3, 4].filter(id => loadedModules.has(main, id))).toEqual([
    0, 1, 2,
  ]);
  expect([0, 1, 2, 3, 4].filter(id => loadedModules.has(nested, id))).toEqual([
    0, 1, 2, 3, 4,
  ]);
});

test('a key depends only on the modules it covers', () => {
  const loadedModules = new LoadedModules();
  const main = loadedModules.add([0, 1, 2], null);

  expect(loadedModules.add([2, 0, 1], null)).toBe(main);
  expect(loadedModules.add([0, 1], null)).not.toBe(main);
  expect(loadedModules.add([3], main)).not.toBe(loadedModules.add([3], null));
});

test('an unknown key covers nothing', () => {
  const loadedModules = new LoadedModules();
  const main = loadedModules.add([0, 1], null);

  expect(loadedModules.has('unknown', 0)).toBe(false);
  expect(loadedModules.add([0, 1], 'unknown')).toBe(main);
});
