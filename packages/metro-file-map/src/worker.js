/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @check-jsdoc
 * @flow strict-local
 * @format
 */

/* eslint-disable import/no-commonjs */

'use strict';

const {createHash} = require('node:crypto');
const fs = require('node:fs');

/** @type {(content: string | Buffer) => string} */
function sha1hex(content) {
  return createHash('sha1').update(content).digest('hex');
}

class Worker {
  /** @type {ReadonlyArray<import('./flow-types').MetadataWorker>} */
  #plugins = [];

  constructor(
    /** @type {import('./flow-types').WorkerSetupArgs} */ {plugins = []},
  ) {
    this.#plugins = plugins.map(({modulePath, setupArgs}) => {
      // $FlowFixMe[unsupported-syntax] - dynamic require
      const mod = require(modulePath);
      const PluginWorker =
        mod.__esModule === true && 'default' in mod ? mod.default : mod;
      return new PluginWorker(setupArgs);
    });
  }

  /** @type {(data: import('./flow-types').WorkerMessage) => import('./flow-types').WorkerMetadata} */
  processFile(data) {
    let content;
    let sha1;
    let stats;

    const {computeSha1, filePath, pluginsToRun, returnStats} = data;

    // Stat before deriving anything, so that the recorded mtime is never newer
    // than the content the data was derived from. `getTime()` truncates to
    // whole milliseconds, as the crawler's mtimes are.
    if (returnStats) {
      const {mtime, size} = fs.statSync(filePath);
      stats = {mtime: mtime.getTime(), size};
    }

    /** @type {() => Buffer} */
    const getContent = () => {
      if (content == null) {
        content = fs.readFileSync(filePath);
      }

      return content;
    };

    const workerUtils = {getContent};
    const pluginData = pluginsToRun.map(pluginIdx =>
      this.#plugins[pluginIdx].processFile(data, workerUtils),
    );

    // If a SHA-1 is requested on update, compute it.
    if (computeSha1) {
      sha1 = sha1hex(getContent());
    }

    return content && data.maybeReturnContent
      ? {content, pluginData, sha1, stats}
      : {pluginData, sha1, stats};
  }
}

let singletonWorker;

/** @type {(args: import('./flow-types').WorkerSetupArgs) => void} */
function setup(args) {
  if (singletonWorker) {
    throw new Error('metro-file-map: setup() should only be called once');
  }
  singletonWorker = new Worker(args);
}

/** @type {(data: import('./flow-types').WorkerMessage) => import('./flow-types').WorkerMetadata} */
function processFile(data) {
  if (!singletonWorker) {
    throw new Error(
      'metro-file-map: setup() must be called before processFile()',
    );
  }
  return singletonWorker.processFile(data);
}

module.exports = {
  /**
   * Called automatically by jest-worker before the first call to `worker` when
   * this module is used as worker thread or child process.
   */
  setup,
  /**
   * Called by jest-worker with each workload
   */
  processFile,
  /**
   * Exposed for use outside a jest-worker context, ie when processing in-band.
   */
  Worker,
};
