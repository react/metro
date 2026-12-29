/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @check-jsdoc
 * @flow
 * @format
 * @oncall react_native
 */

/* eslint-disable import/no-commonjs */

'use strict';

/*::
import type {MetadataWorker} from '../flow-types';
*/

// A plugin worker for tests, whose data for a file is the length of its content.
module.exports = class LazyPluginWorker /*:: implements MetadataWorker */ {
  /** @type {(data: import('../flow-types').WorkerMessage, utils: Readonly<{getContent: () => Buffer}>) => import('../flow-types').V8Serializable} */
  processFile(data, utils) {
    return {length: utils.getContent().toString().length};
  }
};
