/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @check-jsdoc
 * @flow strict-local
 * @format
 * @oncall react_native
 */

/* eslint-disable import/no-commonjs */

'use strict';

const defaultDependencyExtractor = require('./dependencyExtractor');

/** @typedef {import('../../flow-types').MetadataWorker} MetadataWorker */

/** @implements {MetadataWorker} */
class DependencyExtractorWorker /*:: implements MetadataWorker */ {
  /*:: readonly */
  /** @type {import('../../flow-types').DependencyExtractor['extract'] | null | undefined} */
  #dependencyExtractor = undefined;

  constructor(
    /** @type {Readonly<{dependencyExtractor: string | null | undefined}>} */ {
      dependencyExtractor,
    },
  ) {
    if (dependencyExtractor != null) {
      // $FlowFixMe[unsupported-syntax] - dynamic require
      const mod = require(dependencyExtractor);
      let extract = mod?.extract; // CJS export or ESM named export
      if (extract == null && mod?.__esModule === true) {
        extract = mod.default?.extract;
      }
      this.#dependencyExtractor = extract;
    }
  }

  /** @type {(data: import('../../flow-types').WorkerMessage, utils: Readonly<{getContent: () => Buffer}>) => import('../../flow-types').V8Serializable} */
  processFile(data, utils) {
    const content = utils.getContent().toString();
    const {filePath} = data;

    const dependencies =
      this.#dependencyExtractor != null
        ? this.#dependencyExtractor(
            content,
            filePath,
            defaultDependencyExtractor.extract,
          )
        : defaultDependencyExtractor.extract(content);

    // Return as array (PerFileData type)
    return Array.from(dependencies);
  }
}

module.exports = DependencyExtractorWorker;
