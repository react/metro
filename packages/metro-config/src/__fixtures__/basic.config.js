/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

module.exports = {
  // Use cacheVersion as a dummy free text field to check we've read the config
  cacheVersion: 'basic-config',
  serializer: {
    unstable_hermesCompilerPath: '/path/to/hermesc',
  },
};
