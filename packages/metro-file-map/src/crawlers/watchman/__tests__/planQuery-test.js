/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

import {planQuery} from '../planQuery';

describe('planQuery with includeSymlinks: false', () => {
  test('plans a "since" query when a clock and directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: 'clock',
      directoryFilters: ['/dir1', '/dir2'],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('since');
    expect(query).toEqual({
      since: 'clock',
      expression: [
        'allof',
        ['type', 'f'],
        ['anyof', ['dirname', '/dir1'], ['dirname', '/dir2']],
        ['suffix', ['js', 'ts']],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex'],
    });
  });

  test('plans a "since" query when a clock but no directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: 'clock',
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('since');
    expect(query).toEqual({
      since: 'clock',
      expression: ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex'],
    });
  });

  test('plans a "glob" query when directories but no clock are given', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: ['/dir1', '/dir2'],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('glob');
    expect(query).toEqual({
      glob: ['/dir1/**', '/dir2/**'],
      glob_includedotfiles: true,
      expression: ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex'],
    });
  });

  test('plans a "suffix" query when no clock or directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('suffix');
    expect(query).toEqual({
      suffix: ['js', 'ts'],
      expression: ['type', 'f'],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex'],
    });
  });

  test('does not request content.sha1hex if includeSha1 == false', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: false,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('suffix');
    expect(query).toEqual({
      suffix: ['js', 'ts'],
      expression: ['type', 'f'],
      fields: ['name', 'exists', 'mtime_ms', 'size'],
    });
  });
});

test('does not request type if includeSymlinks == false', () => {
  const {query, queryGenerator} = planQuery({
    since: null,
    directoryFilters: [],
    extensions: ['js', 'ts'],
    includeSha1: false,
    includeSymlinks: false,
  });
  expect(queryGenerator).toBe('suffix');
  expect(query).toEqual({
    suffix: ['js', 'ts'],
    expression: ['type', 'f'],
    fields: ['name', 'exists', 'mtime_ms', 'size'],
  });
});

describe('planQuery with includeSymlinks: true', () => {
  test('plans a "since" query when a clock and directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: 'clock',
      directoryFilters: ['/dir1', '/dir2'],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('since');
    expect(query).toEqual({
      since: 'clock',
      expression: [
        'allof',
        [
          'anyof',
          ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
          ['type', 'l'],
        ],
        ['anyof', ['dirname', '/dir1'], ['dirname', '/dir2']],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex', 'type'],
    });
  });

  test('plans a "since" query when a clock but no directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: 'clock',
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('since');
    expect(query).toEqual({
      since: 'clock',
      expression: [
        'anyof',
        ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
        ['type', 'l'],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex', 'type'],
    });
  });

  test('plans a "glob" query when directories but no clock are given', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: ['/dir1', '/dir2'],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('glob');
    expect(query).toEqual({
      glob: ['/dir1/**', '/dir2/**'],
      glob_includedotfiles: true,
      expression: [
        'anyof',
        ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
        ['type', 'l'],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex', 'type'],
    });
  });

  test('plans an "all" query when no clock or directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: true,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: [
        'anyof',
        ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
        ['type', 'l'],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'content.sha1hex', 'type'],
    });
  });

  test('does not request content.sha1hex if includeSha1 == false', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js', 'ts'],
      includeSha1: false,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: [
        'anyof',
        ['allof', ['type', 'f'], ['suffix', ['js', 'ts']]],
        ['type', 'l'],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'type'],
    });
  });
});

test.each([[false], [true]])(
  'queries by the last segment of each extension (includeSymlinks: %s)',
  includeSymlinks => {
    const {query} = planQuery({
      since: 'clock',
      directoryFilters: [],
      extensions: ['js', 'd.ts', 'ts', 'env.local'],
      includeSha1: false,
      includeSymlinks,
    });
    expect(JSON.stringify(query.expression)).toContain(
      JSON.stringify(['suffix', ['js', 'ts', 'local']]),
    );
  },
);

describe('planQuery with additionalFiles', () => {
  const additionalFiles = ['app/.env', 'app/.env.local'];
  const includedFileTerm = [
    'anyof',
    ['suffix', ['js']],
    ['name', additionalFiles, 'wholename'],
  ];

  test('plans an "all" query, not "suffix", when files are listed', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js'],
      additionalFiles,
      includeSha1: false,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: ['allof', ['type', 'f'], includedFileTerm],
      fields: ['name', 'exists', 'mtime_ms', 'size'],
    });
  });

  test('plans an "all" query that matches listed files and symlinks', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js'],
      additionalFiles,
      includeSha1: false,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: [
        'anyof',
        ['allof', ['type', 'f'], includedFileTerm],
        ['type', 'l'],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'type'],
    });
  });
});

describe('planQuery with additionalBasenames', () => {
  const fileTerm = [
    'anyof',
    ['suffix', ['js', 'ts']],
    ['name', ['BUCK'], 'basename'],
  ];

  test('includes files by basename in a "glob" query', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: ['/dir1'],
      additionalBasenames: ['BUCK'],
      extensions: ['js', 'ts'],
      includeSha1: false,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('glob');
    expect(query).toEqual({
      glob: ['/dir1/**'],
      glob_includedotfiles: true,
      expression: ['allof', ['type', 'f'], fileTerm],
      fields: ['name', 'exists', 'mtime_ms', 'size'],
    });
  });

  test('needs no term for a basename that a suffix already matches', () => {
    const options = {
      since: null,
      directoryFilters: [],
      extensions: ['js', 'json'],
      includeSha1: false,
      includeSymlinks: false,
    };
    expect(
      planQuery({
        ...options,
        additionalBasenames: ['package.json', 'BUCK.JSON'],
      }),
    ).toEqual(planQuery(options));
  });

  test('plans an "all" query rather than a "suffix" one when no clock or directories are given', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      additionalBasenames: ['BUCK'],
      extensions: ['js', 'ts'],
      includeSha1: false,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: ['allof', ['type', 'f'], fileTerm],
      fields: ['name', 'exists', 'mtime_ms', 'size'],
    });
  });

  test('includes files by basename alongside symlinks', () => {
    const {query, queryGenerator} = planQuery({
      since: 'clock',
      directoryFilters: [],
      additionalBasenames: ['BUCK'],
      extensions: ['js', 'ts'],
      includeSha1: false,
      includeSymlinks: true,
    });
    expect(queryGenerator).toBe('since');
    expect(query).toEqual({
      since: 'clock',
      expression: ['anyof', ['allof', ['type', 'f'], fileTerm], ['type', 'l']],
      fields: ['name', 'exists', 'mtime_ms', 'size', 'type'],
    });
  });
  test('includes files by path and by basename together', () => {
    const {query, queryGenerator} = planQuery({
      since: null,
      directoryFilters: [],
      extensions: ['js', 'ts'],
      additionalFiles: ['app/.env'],
      additionalBasenames: ['BUCK'],
      includeSha1: false,
      includeSymlinks: false,
    });
    expect(queryGenerator).toBe('all');
    expect(query).toEqual({
      expression: [
        'allof',
        ['type', 'f'],
        [
          'anyof',
          ['suffix', ['js', 'ts']],
          ['name', ['app/.env'], 'wholename'],
          ['name', ['BUCK'], 'basename'],
        ],
      ],
      fields: ['name', 'exists', 'mtime_ms', 'size'],
    });
  });
});
