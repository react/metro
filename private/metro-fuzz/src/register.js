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

/* eslint-disable import/no-commonjs */

'use strict';

// Lets the fuzzer, and the Metro it drives, run from source in the Metro
// monorepo. The project's `metro.config.js` requires this too, so that every
// process that loads it can load the fuzzer's own configuration code. As in
// the entry points of Metro's packages, registering may fail: code that was
// transformed ahead of time needs no registration.
try {
  const register = require('metro-babel-register');
  register.unstable_registerForMetroMonorepo();
  register.register([__dirname]);
} catch {}
