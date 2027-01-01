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

import type {FileMetadata} from '../../flow-types';

import {FileSystemChangeAggregator} from '../FileSystemChangeAggregator';
import {isRegularFile} from '../TreeFS';

let aggregator: FileSystemChangeAggregator;

beforeEach(() => {
  aggregator = new FileSystemChangeAggregator();
});

const FOO = 'foo.js';

test('removing, adding, modifying and removing a file records initial data', () => {
  aggregator.fileRemoved(FOO, makeData(0));
  aggregator.fileAdded(FOO, makeData(1));
  aggregator.fileModified(FOO, makeData(1), makeData(2));
  aggregator.fileRemoved(FOO, makeData(2));
  const changes = getData(aggregator);
  expect(changes.removedFiles.size).toBe(1);
  expect(changes.removedFiles.get(FOO)).toEqual(makeData(0));
});

test('modifying then removing a file records initial data', () => {
  aggregator.fileModified(FOO, makeData(0), makeData(1));
  aggregator.fileRemoved(FOO, makeData(1));
  const changes = getData(aggregator);
  expect(changes.removedFiles.size).toBe(1);
  expect(changes.modifiedFiles.size).toBe(0);
  expect(changes.removedFiles.get(FOO)).toEqual(makeData(0));
});

test('adding, modifying then removing a file records empty changes', () => {
  aggregator.fileAdded(FOO, makeData(0));
  aggregator.fileModified(FOO, makeData(0), makeData(1));
  aggregator.fileRemoved(FOO, makeData(1));
  const changes = getData(aggregator);
  expect(changes.addedFiles.size).toBe(0);
  expect(changes.modifiedFiles.size).toBe(0);
  expect(changes.removedFiles.size).toBe(0);
});

test('removing and re-adding a different kind preserves both changes', () => {
  const link: FileMetadata = [2, 1, 0, null, 'target.js'];
  aggregator.fileModified(FOO, makeData(0), makeData(1));
  aggregator.fileRemoved(FOO, makeData(1));
  aggregator.fileAdded(FOO, link);
  const changes = getData(aggregator);
  expect(changes.removedFiles.get(FOO)).toEqual(makeData(0));
  expect(changes.addedFiles.get(FOO)).toBe(link);
  expect(changes.modifiedFiles.size).toBe(0);
});

test('a temporary link between two regular files cancels out', () => {
  const link: FileMetadata = [1, 1, 0, null, 'target.js'];
  aggregator.fileRemoved(FOO, makeData(0));
  aggregator.fileAdded(FOO, link);
  aggregator.fileRemoved(FOO, link);
  aggregator.fileAdded(FOO, makeData(2));
  expect(aggregator.getSize()).toBe(1);
  expect(getData(aggregator).modifiedFiles.get(FOO)).toEqual(makeData(2));
});

afterEach(() => {
  const {
    addedDirectories,
    removedDirectories,
    addedFiles,
    modifiedFiles,
    removedFiles,
  } = getData(aggregator);
  for (const dir of addedDirectories) {
    expect(removedDirectories.has(dir)).toBe(false);
  }
  for (const path of modifiedFiles.keys()) {
    expect(addedFiles.has(path)).toBe(false);
    expect(removedFiles.has(path)).toBe(false);
  }
  for (const [path, added] of addedFiles) {
    const removed = removedFiles.get(path);
    if (removed != null) {
      expect(isRegularFile(removed)).not.toBe(isRegularFile(added));
    }
  }
});

function makeData(mtime: number = 0): FileMetadata {
  return [mtime, 1, 0, null, 0];
}

function getData(aggregator: FileSystemChangeAggregator) {
  const view = aggregator.getView();
  return {
    addedDirectories: new Set(view.addedDirectories),
    removedDirectories: new Set(view.removedDirectories),
    addedFiles: new Map(Array.from(view.addedFiles, ([k, v]) => [k, v])),
    modifiedFiles: new Map(Array.from(view.modifiedFiles, ([k, v]) => [k, v])),
    removedFiles: new Map(Array.from(view.removedFiles, ([k, v]) => [k, v])),
  };
}
