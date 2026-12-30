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

import type {CrawlerOptions} from '../../../flow-types';

import TreeFS from '../../../lib/TreeFS';
import watchmanCrawl from '../index';
import EventEmitter from 'node:events';
import path from 'node:path';
import nullthrows from 'nullthrows';

class MockClient extends EventEmitter {
  command: JestMockFn<ReadonlyArray<$FlowFixMe>, unknown> = jest.fn();
  end: JestMockFn<[], void> = jest.fn();
}
const mockClient = new MockClient();

// The watch roots don't exist.
jest.mock('../../../lib/canWatchmanSync', () => ({
  __esModule: true,
  default: () => true,
}));
jest.mock('fb-watchman', () => ({
  Client: jest.fn().mockImplementation(() => mockClient),
}));

// /some/path on posix, c:\some\path on Windows
const systemPath: (filePath: string) => string = filePath =>
  watchmanPath(filePath).replace(/\//g, path.sep);

// /some/path on posix, c:/some/path on Windows. Relative unchanged.
const watchmanPath: (filePath: string) => string = filePath =>
  filePath.replace(/^\//, 'C:/');

const DEFAULT_OPTIONS: CrawlerOptions = {
  abortSignal: null,
  computeSha1: true,
  console: global.console,
  extensions: ['js'],
  ignore: () => false,
  includeSymlinks: true,
  onStatus: () => {},
  perfLogger: null,
  previousState: {
    clocks: new Map(),
    fileSystem: new TreeFS({
      rootDir: systemPath('/roots'),
      processFile: () => {
        throw new Error('Not implemented');
      },
    }),
  },
  rootDir: systemPath('/roots'),
  roots: [
    systemPath('/roots/root1/project1'),
    systemPath('/roots/root2/project2'),
  ],
};

const WATCH_PROJECTS = new Map([
  [
    systemPath('/roots/root1/project1'),
    {
      watch: watchmanPath('/roots/root1'),
      relative_path: watchmanPath('project1'),
    },
  ],
  [
    systemPath('/roots/root1/project3'),
    {
      watch: watchmanPath('/roots/root1'),
      relative_path: watchmanPath('project3'),
    },
  ],
  [
    systemPath('/roots/root2/project2'),
    {
      watch: watchmanPath('/roots/root2'),
      relative_path: watchmanPath('project2'),
    },
  ],
  [
    systemPath('/roots/deep/root3/deeper/project'),
    {
      watch: watchmanPath('/roots/deep/root3'),
      relative_path: watchmanPath('deeper/project'),
    },
  ],
]);

describe('Watchman crawler', () => {
  let expectedQueries: Map<
    string /* watch root */,
    Readonly<{query: unknown, result: unknown}>,
  >;
  beforeEach(() => {
    expectedQueries = new Map();
    mockClient.command.mockImplementation(([cmd, root, ...args], cb) => {
      switch (cmd) {
        case 'watch-project':
          expect(args).toEqual([]);
          expect(WATCH_PROJECTS.has(root)).toBe(true);
          const mockResponse = WATCH_PROJECTS.get(root);
          cb(null, mockResponse);
          break;
        case 'query':
          expect(expectedQueries.has(root)).toBe(true);
          const expectationAndResult = nullthrows(expectedQueries.get(root));
          const {query, result} = expectationAndResult;
          expect(args).toEqual([query]);
          cb(null, result);
          break;
        default:
          throw new Error(`Unexpected command: ${cmd}`);
      }
    });
  });

  test('executes glob queries when there are no matching clocks', async () => {
    expectedQueries = new Map([
      [
        watchmanPath('/roots/root1'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project1/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root1:1234',
            files: [],
          },
        },
      ],
      [
        watchmanPath('/roots/root2'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project2/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root2:1234',
            files: [],
          },
        },
      ],
    ]);

    const crawlResult = await watchmanCrawl(DEFAULT_OPTIONS);

    expect(crawlResult).toEqual({
      changedFiles: new Map(),
      removedFiles: new Set(),
      clocks: new Map([
        ['root1', 'c:root1:1234'],
        ['root2', 'c:root2:1234'],
      ]),
    });
  });

  test('executes since queries when previousState has matching clocks', async () => {
    expectedQueries = new Map([
      [
        watchmanPath('/roots/root1'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            since: 'c:root1:1234',
          },
          result: {
            clock: 'c:root1:5678',
            files: [],
          },
        },
      ],
      [
        watchmanPath('/roots/root2'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project2/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root2:1234',
            files: [],
          },
        },
      ],
    ]);

    const crawlResult = await watchmanCrawl({
      ...DEFAULT_OPTIONS,
      previousState: {
        ...DEFAULT_OPTIONS.previousState,
        clocks: new Map([[watchmanPath('root1'), 'c:root1:1234']]),
      },
    });

    expect(crawlResult).toEqual({
      changedFiles: new Map(),
      removedFiles: new Set(),
      clocks: new Map([
        [watchmanPath('root1'), 'c:root1:5678'],
        [watchmanPath('root2'), 'c:root2:1234'],
      ]),
    });
  });

  test('includes listed files under a crawled root, whatever their extension', async () => {
    mockClient.command.mockClear();
    const fileResult = (name: string) => ({
      name,
      exists: true,
      type: 'f',
      mtime_ms: 1,
      size: 1,
    });
    expectedQueries = new Map([
      [
        watchmanPath('/roots/root1'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project1/**', 'project3/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root1:1234',
            files: [
              fileResult('project1/.env'),
              fileResult('project1/.env.local'),
              fileResult('project1/index.js'),
              fileResult('project3/.env'),
              fileResult('project3/.env.local'),
            ],
          },
        },
      ],
      [
        watchmanPath('/roots/root2'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project2/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root2:1234',
            files: [],
          },
        },
      ],
    ]);

    const {changedFiles} = await watchmanCrawl({
      ...DEFAULT_OPTIONS,
      roots: [
        systemPath('/roots/root1/project1'),
        systemPath('/roots/root1/project3'),
        systemPath('/roots/root2/project2'),
      ],
      additionalFiles: [
        systemPath('/roots/root1/project1/.env'),
        systemPath('/roots/root1/project3/.env'),
        // Under a watch root, but not under a crawled root
        systemPath('/roots/root2/other/.env'),
      ],
    });

    expect([...changedFiles.keys()].sort()).toEqual([
      path.join('root1', 'project1', '.env'),
      path.join('root1', 'project1', 'index.js'),
      path.join('root1', 'project3', '.env'),
    ]);
    const expressions = new Map(
      mockClient.command.mock.calls
        .filter(([[command]]) => command === 'query')
        .map(([[, root, query]]) => [root, JSON.stringify(query.expression)]),
    );
    expect(expressions.get(watchmanPath('/roots/root1'))).toContain(
      JSON.stringify(['name', ['project1/.env', 'project3/.env'], 'wholename']),
    );
    expect(expressions.get(watchmanPath('/roots/root2'))).not.toContain(
      'wholename',
    );
  });

  test('includes files by basename regardless of extension', async () => {
    mockClient.command.mockClear();
    const fileResult = (name: string) => ({
      name,
      exists: true,
      type: 'f',
      mtime_ms: 1,
      size: 1,
    });
    expectedQueries = new Map([
      [
        watchmanPath('/roots/root1'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            glob: ['project1/**'],
            glob_includedotfiles: true,
          },
          result: {
            clock: 'c:root1:1234',
            files: [
              fileResult('project1/BUCK'),
              fileResult('project1/BUCK.v2'),
              fileResult('project1/index.js'),
            ],
          },
        },
      ],
    ]);

    const {changedFiles} = await watchmanCrawl({
      ...DEFAULT_OPTIONS,
      roots: [systemPath('/roots/root1/project1')],
      additionalBasenames: ['BUCK'],
    });

    expect([...changedFiles.keys()].sort()).toEqual([
      path.join('root1', 'project1', 'BUCK'),
      path.join('root1', 'project1', 'index.js'),
    ]);
    const queries = mockClient.command.mock.calls
      .filter(([[command]]) => command === 'query')
      .map(([[, , query]]) => JSON.stringify(query.expression));
    expect(queries).toEqual([
      expect.stringContaining(JSON.stringify(['name', ['BUCK'], 'basename'])),
    ]);
  });

  test('matches and returns posix clock paths', async () => {
    expectedQueries = new Map([
      [
        watchmanPath('/roots/deep/root3'),
        {
          query: {
            expression: expect.any(Array),
            fields: expect.any(Array),
            since: 'c:root3:1234',
          },
          result: {
            clock: 'c:root3:5678',
            files: [],
          },
        },
      ],
    ]);

    const crawlResult = await watchmanCrawl({
      ...DEFAULT_OPTIONS,
      roots: [systemPath('/roots/deep/root3/deeper/project')],
      previousState: {
        ...DEFAULT_OPTIONS.previousState,
        clocks: new Map([[watchmanPath('deep/root3'), 'c:root3:1234']]),
      },
    });

    expect(crawlResult).toEqual({
      changedFiles: new Map(),
      removedFiles: new Set(),
      clocks: new Map([[watchmanPath('deep/root3'), 'c:root3:5678']]),
    });
  });
});
