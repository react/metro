/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

'use strict';

declare var __METRO_LIVE_BINDINGS__: boolean;

// A polyfill is built as a script, as the module system is.
global.polyfillLiveBindings =
  typeof __METRO_LIVE_BINDINGS__ !== 'undefined' && __METRO_LIVE_BINDINGS__;
