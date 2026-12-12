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

import type {LookupObservations} from '../../../DeltaBundler/types';

import memoizeObserved from '../memoizeObserved';
import {createObservations} from '../ModuleResolution';

describe('memoizeObserved', () => {
  // Looks a path up, observing the existence of `<path>.js` and, for a path
  // under `link/`, the content of `link`.
  const lookup = jest.fn(
    (path: string, observations: ?LookupObservations): string => {
      observations?.existence.add(path + '.js');
      if (path.startsWith('link/')) {
        observations?.content.add('link');
      }
      return path.toUpperCase();
    },
  );

  beforeEach(() => {
    lookup.mockClear();
  });

  test('looks each path up once, and gives every caller what it observed', () => {
    const memoized = memoizeObserved(lookup);
    const first = createObservations();
    const second = createObservations();

    expect(memoized('link/a', first)).toBe('LINK/A');
    expect(memoized('link/a', second)).toBe('LINK/A');

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(first.lookups).toEqual([
      {existence: ['link/a.js'], content: ['link']},
    ]);
    // Shared, not copied
    expect(second.lookups[0]).toBe(first.lookups[0]);
  });

  test('gives a lookup that observed one path the path itself', () => {
    const memoized = memoizeObserved(lookup);
    const observations = createObservations();
    memoized('a', observations);
    memoized('b', observations);
    expect(observations.lookups).toEqual(['a.js', 'b.js']);
  });

  test('gives what a lookup that throws observed, and looks it up again', () => {
    const error = new Error('Malformed');
    const throwing = jest.fn(
      (path: string, observations: ?LookupObservations) => {
        observations?.existence.add(path);
        throw error;
      },
    );
    const memoized = memoizeObserved(throwing);
    const observations = createObservations();

    expect(() => memoized('a', observations)).toThrow(error);
    expect(() => memoized('a', observations)).toThrow(error);

    expect(throwing).toHaveBeenCalledTimes(2);
    expect(observations.lookups).toEqual(['a', 'a']);
  });

  test('looks a path up on every call without observations', () => {
    const memoized = memoizeObserved(lookup);
    expect(memoized('a')).toBe('A');
    const observations = createObservations();
    expect(memoized('a', observations)).toBe('A');
    expect(memoized('a')).toBe('A');

    expect(lookup).toHaveBeenCalledTimes(3);
    expect(observations.lookups).toEqual(['a.js']);
  });
});
