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
  ObservedLookup,
  ResolutionObservations,
} from '../../DeltaBundler/types';
import type {ObservedChanges} from '../ObservationIndex';
import type {ChangeEvent} from 'metro-file-map';

import ObservationIndex, {getObservedChanges} from '../ObservationIndex';
import {HastePlugin} from 'metro-file-map';
import path from 'node:path';

function record({
  lookups = [],
  haste,
}: {
  lookups?: ReadonlyArray<ObservedLookup>,
  haste?: ReadonlyArray<string>,
}): ResolutionObservations {
  return {lookups: [...lookups], haste: haste == null ? null : new Set(haste)};
}

function changes({
  addedOrRemoved = [],
  modified = [],
  symlinks = [],
  hasteNames = [],
}: {
  addedOrRemoved?: ReadonlyArray<string>,
  modified?: ReadonlyArray<string>,
  symlinks?: ReadonlyArray<string>,
  hasteNames?: ReadonlyArray<string> | 'all',
}): ObservedChanges {
  return {
    // As from a change event, in which a symlink is also added or modified.
    addedOrRemoved: new Set([...addedOrRemoved, ...symlinks]),
    modified: new Set(modified),
    symlinks: new Set(symlinks),
    hasteNames: hasteNames === 'all' ? 'all' : new Set(hasteNames),
  };
}

describe('ObservationIndex', () => {
  let index: ObservationIndex<string>;
  // A path missing beneath a real directory
  const missingInDir = path.join('src', 'node_modules', '@s');

  beforeEach(() => {
    index = new ObservationIndex();
    // Lookups that observed one path's existence, given as the path
    index.set(
      'existence',
      record({lookups: ['a.ios.js', 'node_modules', missingInDir]}),
    );
    index.set(
      'content',
      record({lookups: [{existence: ['b.ios.js'], content: ['link', 'dir']}]}),
    );
    index.set('haste', record({lookups: ['c.ios.js'], haste: ['Foo', 'Baz']}));
  });

  test.each([
    // Existence is invalidated by additions and removals only
    [{addedOrRemoved: ['a.ios.js']}, ['existence']],
    [{addedOrRemoved: ['node_modules']}, ['existence']],
    [{modified: ['a.ios.js']}, []],
    // And by a symlink above it, which may replace a real directory
    [{symlinks: [path.join('src', 'node_modules')]}, ['existence']],
    [{symlinks: ['src']}, ['existence']],
    [{symlinks: [path.join('src', 'node')]}, []],
    [{symlinks: [missingInDir]}, ['existence']],
    // Content by modification, as well as by addition or removal
    [{modified: ['link']}, ['content']],
    [{modified: ['dir']}, ['content']],
    [{addedOrRemoved: ['link']}, ['content']],
    [{addedOrRemoved: ['b.ios.js']}, ['content']],
    // Haste names by name, or all names
    [{hasteNames: ['Foo']}, ['haste']],
    [{hasteNames: ['Baz']}, ['haste']],
    [{hasteNames: ['Bar']}, []],
    [{hasteNames: 'all'}, ['haste']],
    // Several keys by one batch
    [
      {addedOrRemoved: ['a.ios.js'], modified: ['link'], hasteNames: ['Foo']},
      ['existence', 'content', 'haste'],
    ],
    // Unrelated paths
    [{addedOrRemoved: ['a.js'], modified: ['a.js']}, []],
  ])('changes %j invalidate %j', (given, expected) => {
    expect(index.getInvalidated(changes(given))).toEqual(new Set(expected));
  });

  test('invalidates a key whose lookup observed a path beneath a symlink', () => {
    index.set(
      'nested',
      record({lookups: [{existence: [path.join('lib', 'x.js')], content: []}]}),
    );
    expect(index.getInvalidated(changes({symlinks: ['lib']}))).toEqual(
      new Set(['nested']),
    );
  });

  test('sees content first observed after a batch that only modified it', () => {
    const modification = changes({modified: ['g.json']});
    expect(index.getInvalidated(modification)).toEqual(new Set());

    index.set(
      'later',
      record({lookups: [{existence: [], content: ['g.json']}]}),
    );
    expect(index.getInvalidated(modification)).toEqual(new Set(['later']));
  });

  test.each([
    [[path.join('src', 'node_modules'), 'lib'], ['existence']],
    [['src', path.join('x', 'y', 'z')], ['existence']],
    [[path.join('src', 'node'), path.join('src', 'node_modules', '@')], []],
  ])('symlinks %j among many others invalidate %j', (given, expected) => {
    const others = Array.from({length: 10000}, (_, i) =>
      path.join('others', String(i), 'x'.repeat(i % 50)),
    );
    expect(
      index.getInvalidated(changes({symlinks: [...others, ...given]})),
    ).toEqual(new Set(expected));
  });

  test('replaces, and forgets, what a key observed', () => {
    index.set('existence', record({lookups: ['b.js']}));
    expect(
      index.getInvalidated(changes({addedOrRemoved: ['a.ios.js']})),
    ).toEqual(new Set());
    expect(index.getInvalidated(changes({addedOrRemoved: ['b.js']}))).toEqual(
      new Set(['existence']),
    );

    index.delete('existence');
    expect(index.getInvalidated(changes({addedOrRemoved: ['b.js']}))).toEqual(
      new Set(),
    );
  });
});

describe('getObservedChanges', () => {
  const file = (
    canonicalPath: string,
    isSymlink: boolean = false,
  ): [string, {isSymlink: boolean}] => [canonicalPath, {isSymlink}];

  function changeEvent(
    given: Partial<{...ChangeEvent['changes']}>,
    pluginChanges: ?ReadonlyMap<string, unknown> = new Map(),
  ): ChangeEvent {
    return {
      changes: {
        addedDirectories: [],
        removedDirectories: [],
        addedFiles: [],
        modifiedFiles: [],
        removedFiles: [],
        ...given,
      },
      // $FlowFixMe[incompatible-type] Null stands for a file map that doesn't report plugin changes
      pluginChanges,
      rootDir: '/root',
    };
  }

  const inDir = path.join('dir', 'a.js');
  const inParent = path.join('..', 'b.js');

  test.each([
    // An added or removed entry modifies its directory
    [{addedFiles: [file(inDir)]}, [inDir], ['dir']],
    [{removedFiles: [file(inDir)]}, [inDir], ['dir']],
    [{addedDirectories: [inDir]}, [inDir], ['dir']],
    [{removedDirectories: [inDir]}, [inDir], ['dir']],
    [{addedFiles: [file('a.js')]}, ['a.js'], ['']],
    [{addedFiles: [file(inParent)]}, [inParent], ['..']],
    // A modified file doesn't
    [{modifiedFiles: [file(inDir)]}, [], [inDir]],
  ])('changes %j add or remove %j and modify %j', (given, added, modified) => {
    expect(getObservedChanges(changeEvent(given), null)).toEqual(
      changes({addedOrRemoved: added, modified}),
    );
  });

  test.each([
    [{addedFiles: [file(inDir, true)]}, [inDir], ['dir']],
    // A symlink is reported as modified when it replaces a file
    [{modifiedFiles: [file(inDir, true)]}, [inDir], [inDir]],
  ])(
    'changes %j to a symlink add or remove %j and modify %j',
    (given, added, modified) => {
      expect(getObservedChanges(changeEvent(given), null)).toEqual(
        changes({addedOrRemoved: added, modified, symlinks: [inDir]}),
      );
    },
  );

  const hastePlugin = new HastePlugin({
    enableHastePackages: false,
    failValidationOnConflicts: false,
    hasteImplModulePath: null,
    perfLogger: null,
    platforms: new Set(),
    rootDir: '/root',
  });

  test.each([
    [new Map([['haste', {changedNames: new Set(['Foo'])}]]), true, ['Foo']],
    [new Map([['other', {changedNames: new Set(['Foo'])}]]), true, []],
    // A file map that doesn't report plugin changes
    [null, true, 'all'],
    // A file map without Haste
    [null, false, []],
  ])(
    'plugin changes %p, with a Haste plugin: %p, give Haste names %p',
    (pluginChanges, withHastePlugin, expected) => {
      expect(
        getObservedChanges(
          changeEvent({}, pluginChanges),
          withHastePlugin ? hastePlugin : null,
        ).hasteNames,
      ).toEqual(expected === 'all' ? 'all' : new Set(expected));
    },
  );
});
