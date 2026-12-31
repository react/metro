/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import typeof PathModule from 'node:path';

let mockPathModule: PathModule;
jest.mock('node:path', () => mockPathModule);

describe.each([
  ['posix', '/'],
  ['win32', 'C:\\'],
])('PathMap on %s', (platform, fsRoot) => {
  let PathMap;
  let p: (...segments: ReadonlyArray<string>) => string;

  beforeEach(() => {
    jest.resetModules();
    mockPathModule = jest.requireActual<PathModule>('node:path')[platform];
    PathMap = require('../PathMap').PathMap;
    p = (...segments) => mockPathModule.join(fsRoot, ...segments);
  });

  test('lists the keys beneath a directory, whether or not it is a key', () => {
    const map = new PathMap<number>();
    map.set(p('root', 'a'), 1);
    map.set(p('root', 'a', 'b', 'c'), 2);
    map.set(p('root', 'ab'), 3);
    expect(map.keysBeneath(p('root', 'a'))).toEqual([p('root', 'a', 'b', 'c')]);
    expect(map.keysBeneath(p('root', 'a', 'b'))).toEqual([
      p('root', 'a', 'b', 'c'),
    ]);
    expect(map.keysBeneath(p('root', 'a', 'b', 'c'))).toEqual([]);
    expect(map.keysBeneath(p('missing'))).toEqual([]);
    expect(map.keysBeneath(fsRoot).sort()).toEqual(map.keys().sort());
  });

  test('keeps the keys beneath a deleted key', () => {
    const map = new PathMap<number>();
    map.set(p('root', 'a'), 1);
    map.set(p('root', 'a', 'b', 'c'), 2);
    expect(map.delete(p('root', 'a'))).toBe(true);
    expect(map.delete(p('root', 'a'))).toBe(false);
    expect(map.has(p('root', 'a'))).toBe(false);
    expect(map.keysBeneath(p('root'))).toEqual([p('root', 'a', 'b', 'c')]);
    expect(map.get(p('root', 'a', 'b', 'c'))).toBe(2);
  });

  test('matches a scan of every key through a sequence of changes', () => {
    const map = new PathMap<number>();
    const expected = new Map<string, number>();
    // A fixed linear congruential generator, so that failures reproduce.
    let seed = 1;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const randomPath = () =>
      p(...Array.from({length: random(5)}, () => ['a', 'ab', 'b'][random(3)]));

    for (let i = 0; i < 5000; i++) {
      const key = randomPath();
      if (random(2) === 0) {
        map.set(key, i);
        expected.set(key, i);
      } else {
        expect(map.delete(key)).toBe(expected.delete(key));
      }
      const dir = randomPath();
      const prefix = dir.endsWith(mockPathModule.sep)
        ? dir
        : dir + mockPathModule.sep;
      expect(map.keysBeneath(dir).sort()).toEqual(
        [...expected.keys()]
          .filter(k => k !== dir && k.startsWith(prefix))
          .sort(),
      );
      expect(map.get(key)).toBe(expected.get(key));
    }
    expect(map.keys().sort()).toEqual([...expected.keys()].sort());
  });
});
