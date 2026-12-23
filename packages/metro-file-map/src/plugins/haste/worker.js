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

const excludedExtensions = require('../../workerExclusionList');
const path = require('node:path');

/** @typedef {import('../../flow-types').MetadataWorker} MetadataWorker */

const PACKAGE_JSON = path.sep + 'package.json';

/** @implements {MetadataWorker} */
class Worker /*:: implements MetadataWorker */ {
  /*:: readonly */
  /** @type {Readonly<{getHasteName: (v: string) => string | null | undefined}> | null | undefined} */
  #hasteImpl = null;

  constructor(
    /** @type {Readonly<{hasteImplModulePath: string | null | undefined}>} */ {
      hasteImplModulePath,
    },
  ) {
    if (hasteImplModulePath != null) {
      // $FlowFixMe[unsupported-syntax] - dynamic require
      const mod = require(hasteImplModulePath);
      this.#hasteImpl =
        mod.__esModule === true && 'default' in mod ? mod.default : mod;
    }
  }

  /** @type {(data: import('../../flow-types').WorkerMessage, utils: Readonly<{getContent: () => Buffer}>) => import('../../flow-types').V8Serializable} */
  processFile(data, utils) {
    /** @type {string | null} */
    let hasteName = null;
    const {filePath} = data;
    if (filePath.endsWith(PACKAGE_JSON)) {
      // Process a package.json that is returned as a PACKAGE type with its name.
      try {
        const fileData = JSON.parse(utils.getContent().toString());
        if (fileData.name) {
          hasteName = fileData.name;
        }
      } catch (err) {
        throw new Error(`Cannot parse ${filePath} as JSON: ${err.message}`);
      }
    } else if (
      !excludedExtensions.has(filePath.substr(filePath.lastIndexOf('.')))
    ) {
      if (!this.#hasteImpl) {
        throw new Error('computeHaste is true but hasteImplModulePath not set');
      }
      // Process a random file that is returned as a MODULE.
      hasteName = this.#hasteImpl.getHasteName(filePath) || null;
    }
    return hasteName;
  }
}

module.exports = Worker;
