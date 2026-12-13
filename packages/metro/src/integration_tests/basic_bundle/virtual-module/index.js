/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

declare var require: {
  (id: string | number): any,
  resolveWeak: (id: string) => string | number,
};

const {default: bumpFromSibling} = require('./sibling');
// `test:bump` is resolved by the test's `resolveRequest` to a virtual
// module anchored at this file. Its relative import resolves from here.
const virtual = require('test:bump');
const {default: double} = require('test:typed');

const weakId = require.resolveWeak('test:bump');

const dynamicRequire = require;

module.exports = {
  fromVirtual: virtual.default(10) as number,
  // Same source, different importer: a separate module instance sharing the
  // counter it imports.
  fromSibling: bumpFromSibling(100) as number,
  // Requiring by the weak id reaches the same instance as the static require.
  fromWeakId: dynamicRequire(weakId).default(1000) as number,
  weakIdIsOwnModuleId: weakId === virtual.ownModuleId,
  fromTyped: double(10.5) as number,
};
