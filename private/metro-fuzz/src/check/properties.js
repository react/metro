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

/**
 * The expectations the fuzzer holds Metro to. Each follows from Metro's
 * documentation (cited) or from what any server must do, and none describes a
 * particular bug: a failure means Metro behaved in a way the documentation
 * says it doesn't, whatever the cause.
 *
 * The runner checks each one (see `runScenario.js`) and reports its id.
 */
export type Property = Readonly<{
  id: string,
  expectation: string,
  basis: string,
}>;

const PROPERTIES: ReadonlyArray<Property> = [
  {
    id: 'settled-output-matches-a-fresh-build',
    expectation:
      'Once a server has observed every change to the file system, each bundle it serves, ' +
      'with its source map, equals what a fresh server, reading no cache, serves for the same ' +
      'URL, or both fail the same way. This holds whatever the server has been through: ' +
      'incremental rebuilds, transform and file map caches written by it or by other servers, ' +
      'restarts after being killed, and each watcher backend.',
    basis:
      'Concepts.md (dependency graph, file watching): Metro "updates it incrementally when ' +
      'files change, instead of rebuilding the whole bundle". Caching.md: Metro "doesn\'t ' +
      'retransform a module unless its source code (or the current configuration) has ' +
      'changed". Configuration.md documents the options subjects vary (watcher backend, ' +
      'workers, caches, lazy SHA-1) as affecting only how Metro does its work.',
  },
  {
    id: 'hmr-matches-a-fresh-load',
    expectation:
      'An app that loaded a development bundle and has applied every HMR update since ' +
      'renders exactly what an app that freshly loads the bundle a fresh server serves ' +
      'renders, as long as that bundle builds and runs. Generated modules keep to Fast ' +
      "Refresh's assumptions: they read their dependencies only when rendered, and export " +
      'either only components or only other values.',
    basis:
      'Concepts.md: the server "keeps the bundle updated as you edit files, powering Fast ' +
      'Refresh". React Native\'s Fast Refresh documentation: edits to a module re-run it and ' +
      'its importers up to modules that export only components, and fall back to a full ' +
      'reload otherwise.',
  },
  {
    id: 'cache-keys-identify-outputs',
    expectation:
      'A transform cache key never stands for two different transform results, across ' +
      'every server, configuration and restart in a scenario.',
    basis:
      'Caching.md: "Cache entries are keyed by the module\'s path and contents, the ' +
      'transform options and the transformer configuration". GettingStarted.md, ' +
      '`getCacheKey`: lets Metro "tie each transformed file to the transformer that produced it".',
  },
  {
    id: 'interfaces-agree',
    expectation:
      'Every documented way of getting a bundle gives the same one: a plain or multipart ' +
      'response from the server, and `metro build` with the same options. ' +
      '`metro get-dependencies` lists exactly the files the bundle includes.',
    basis:
      'CLI.md: `build` is "Equivalent to `runBuild`", and `get-dependencies` "Lists all ' +
      'files bundled for a given entry point ... including every resolution of an ' +
      'asset". GettingStarted.md and Bundling.md describe the server\'s bundle.',
  },
  {
    id: 'not-modified-only-when-unchanged',
    expectation:
      'A server answers a bundle request that carries the `Last-Modified` date it sent ' +
      "before with 304 Not Modified only if the bundle hasn't changed since.",
    basis: 'HTTP semantics of `Last-Modified`, which bundle responses carry.',
  },
  {
    id: 'terminal-output-stays-neat',
    expectation:
      "Written to a pipe, Metro's terminal output is plain, complete lines: text that " +
      "comes from apps or files can't move the cursor, erase output or otherwise control " +
      'a terminal, and each printable message an app logs appears in it.',
    basis:
      'metro-core\'s Terminal: it "ensures the output stays neat: no missing newlines, no ' +
      'mangled log lines", and "In non-interactive terminals this is the same as ' +
      '`console.log`". Configuration.md, `forwardClientLogs`: client logs are forwarded ' +
      'to the reporter.',
  },
  {
    id: 'watcher-observes-changes',
    expectation:
      'A file created in a watched root is soon visible to the server: served by URL, as ' +
      'every file in the file map is.',
    basis:
      'Concepts.md (file watching): "Metro listens for files being added, changed or deleted ' +
      'in the project root and watch folders".',
  },
  {
    id: 'starts-like-a-fresh-server',
    expectation:
      'A server initializes whenever a fresh server would on the same files: options ' +
      'documented to affect performance, and caches left by earlier runs, never stop it.',
    basis:
      'Troubleshooting.md lists resetting caches as a workaround, not a requirement; ' +
      'Configuration.md documents the varied options as performance options.',
  },
  {
    id: 'never-crashes',
    expectation:
      'A server process never exits on its own or reports an uncaught exception or ' +
      'unhandled rejection, whatever its files contain or how fast they change.',
    basis:
      'A development server is documented to run while files are edited (Concepts.md).',
  },
  {
    id: 'requests-complete',
    expectation:
      'Every request a running server receives gets a complete response, unless the client ' +
      'abandons it.',
    basis: 'GettingStarted.md, "URL and bundle request".',
  },
  {
    id: 'responses-are-well-formed',
    expectation:
      'A successful bundle response is valid JavaScript in the documented bundle format, its ' +
      'source map builds whenever it does, and an error response is the documented JSON.',
    basis: 'Bundling.md (bundle format), GettingStarted.md (source maps).',
  },
  {
    id: 'shuts-down-when-closed',
    expectation:
      'Once the HTTP server `runServer` returned is closed, the process can exit: Metro ' +
      'keeps nothing running.',
    basis: 'API.md, `runServer`.',
  },
];

export default PROPERTIES;
