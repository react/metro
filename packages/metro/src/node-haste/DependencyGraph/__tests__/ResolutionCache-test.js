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

import type {
  BundlerResolution,
  ResolutionObservations,
} from '../../../DeltaBundler/types';
import type {ChangeEvent} from 'metro-file-map';

import ResolutionCache from '../ResolutionCache';

type Resolve = (observations: {...ResolutionObservations}) => BundlerResolution;

// Resolves to `resolution`, observing the existence of `existence`.
function observing(
  resolution: BundlerResolution,
  existence: ReadonlyArray<string>,
): Resolve {
  return observations => {
    observations.lookups.push({existence, content: []});
    return resolution;
  };
}

function sourceFile(filePath: string): BundlerResolution {
  return {type: 'sourceFile', filePath};
}

function virtualModule(filePath: string): BundlerResolution {
  return {type: 'virtualModule', filePath, source: Buffer.from(''), sha1: ''};
}

function changeEvent(
  changes: Partial<{...ChangeEvent['changes']}>,
): ChangeEvent {
  return {
    changes: {
      addedDirectories: [],
      removedDirectories: [],
      addedFiles: [],
      modifiedFiles: [],
      removedFiles: [],
      ...changes,
    },
    pluginChanges: new Map(),
    rootDir: '/root',
  };
}

const file = (canonicalPath: string): [string, {isSymlink: boolean}] => [
  canonicalPath,
  {isSymlink: false},
];

describe('ResolutionCache', () => {
  let cache: ResolutionCache;

  // Resolves a dependency on `./foo` from a module in `/root`.
  const resolveFoo = (
    originModulePath: string,
    resolve: Resolve,
    platform: string = 'ios',
  ) =>
    cache.resolve('{}', '/root', originModulePath, './foo', platform, resolve);

  // The modules that `changes` invalidate, found at once.
  const invalidate = (changes: Partial<{...ChangeEvent['changes']}>) =>
    new Set(cache.invalidate(changeEvent(changes)));

  // For a dependency whose resolution is expected to be held.
  const resolveHeld = (): BundlerResolution => {
    throw new Error('Expected a held resolution');
  };

  beforeEach(() => {
    cache = new ResolutionCache(null);
  });

  test('gives modules of a directory one resolution, per platform', () => {
    const ios = sourceFile('/root/foo.ios.js');
    const android = sourceFile('/root/foo.android.js');
    const resolve = jest.fn(() => ios);

    expect(resolveFoo('/root/a.js', resolve)).toBe(ios);
    expect(resolveFoo('/root/b.js', resolve)).toBe(ios);
    expect(resolveFoo('/root/a.js', () => android, 'android')).toBe(android);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  test('gives each module its own resolution of a virtual module', () => {
    const fromA = virtualModule('virtual:/root/a.js.foo');
    const fromB = virtualModule('virtual:/root/b.js.foo');
    const resolveFromA = jest.fn(() => fromA);

    expect(resolveFoo('/root/a.js', resolveFromA)).toBe(fromA);
    expect(resolveFoo('/root/b.js', () => fromB)).toBe(fromB);
    expect(resolveFoo('/root/a.js', resolveFromA)).toBe(fromA);
    expect(resolveFromA).toHaveBeenCalledTimes(1);
  });

  test('resolves again after any change event', () => {
    const before = sourceFile('/root/foo.js');
    const after = sourceFile('/root/foo.js');
    resolveFoo('/root/a.js', () => before);

    cache.invalidate(changeEvent({modifiedFiles: [file('unrelated.js')]}));

    expect(resolveFoo('/root/a.js', () => after)).toBe(after);
  });

  test('reports the modules given a resolution that a change invalidates', () => {
    resolveFoo(
      '/root/a.js',
      observing(sourceFile('/root/foo.js'), ['foo.ios.js']),
    );
    resolveFoo('/root/b.js', resolveHeld);
    cache.resolve(
      '{}',
      '/root',
      '/root/c.js',
      './bar',
      'ios',
      observing(sourceFile('/root/bar.js'), ['bar.ios.js']),
    );

    expect(invalidate({addedFiles: [file('foo.ios.js')]})).toEqual(
      new Set(['/root/a.js', '/root/b.js']),
    );
    // Once, since the resolution is no longer held
    expect(invalidate({removedFiles: [file('foo.ios.js')]})).toEqual(new Set());
  });

  test('keeps the modules of a resolution that is resolved again', () => {
    resolveFoo(
      '/root/a.js',
      observing(sourceFile('/root/foo.js'), ['foo.ios.js']),
    );
    resolveFoo('/root/b.js', resolveHeld);
    cache.invalidate(changeEvent({modifiedFiles: [file('unrelated.js')]}));
    resolveFoo(
      '/root/a.js',
      observing(sourceFile('/root/foo.js'), ['foo.native.js']),
    );

    expect(invalidate({addedFiles: [file('foo.ios.js')]})).toEqual(new Set());
    expect(invalidate({addedFiles: [file('foo.native.js')]})).toEqual(
      new Set(['/root/a.js', '/root/b.js']),
    );
  });

  test('applies a change event once', () => {
    const resolve = jest.fn(
      observing(sourceFile('/root/foo.js'), ['foo.ios.js']),
    );
    resolveFoo('/root/a.js', resolve);
    const event = changeEvent({addedFiles: [file('foo.ios.js')]});

    const invalidated = cache.invalidate(event);
    expect(new Set(invalidated)).toEqual(new Set(['/root/a.js']));
    resolveFoo('/root/a.js', resolve);

    expect(cache.invalidate(event)).toBe(invalidated);
    resolveFoo('/root/a.js', resolve);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test('applies changes recorded together in one batch', () => {
    resolveFoo(
      '/root/a.js',
      observing(sourceFile('/root/foo.js'), ['foo.ios.js']),
    );
    resolveFoo(
      '/root/b.js',
      observing(sourceFile('/root/foo.js'), ['foo.native.js']),
      'android',
    );

    const first = cache.invalidate(
      changeEvent({addedFiles: [file('foo.ios.js')]}),
    );
    const second = cache.invalidate(
      changeEvent({addedFiles: [file('foo.native.js')]}),
    );

    expect(second).toBe(first);
    expect(new Set(first)).toEqual(new Set(['/root/a.js', '/root/b.js']));
  });

  test('applies recorded changes before resolving again', () => {
    resolveFoo(
      '/root/a.js',
      observing(sourceFile('/root/foo.js'), ['foo.ios.js']),
    );
    const invalidated = cache.invalidate(
      changeEvent({addedFiles: [file('foo.ios.js')]}),
    );
    // Resolved again from another module in the same directory, observing
    // something else.
    resolveFoo(
      '/root/b.js',
      observing(sourceFile('/root/foo.ios.js'), ['foo.native.js']),
    );

    expect(new Set(invalidated)).toEqual(new Set(['/root/a.js']));
  });

  describe('a resolution that failed', () => {
    const error = new Error('Unable to resolve');

    beforeEach(() => {
      expect(() =>
        resolveFoo('/root/a.js', () => {
          throw error;
        }),
      ).toThrow(error);
    });

    test('is not held', () => {
      const resolution = sourceFile('/root/foo.js');
      expect(resolveFoo('/root/a.js', () => resolution)).toBe(resolution);
    });

    test.each([
      [{addedFiles: [file('unrelated.js')]}],
      [{removedFiles: [file('unrelated.js')]}],
      [{addedDirectories: ['unrelated']}],
      [{removedDirectories: ['unrelated']}],
      [{modifiedFiles: [file('package.json')]}],
    ])('has its module reported by changes %j', changes => {
      expect(invalidate(changes)).toEqual(new Set(['/root/a.js']));
      // Once, unless it fails again
      expect(invalidate(changes)).toEqual(new Set());
    });

    test('has its module kept through changes that cannot resolve it', () => {
      expect(invalidate({modifiedFiles: [file('unrelated.js')]})).toEqual(
        new Set(),
      );
      expect(invalidate({addedFiles: [file('unrelated.js')]})).toEqual(
        new Set(['/root/a.js']),
      );
    });
  });
});
