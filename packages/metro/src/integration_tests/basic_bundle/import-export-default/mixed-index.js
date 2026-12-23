/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

// Through a re-export, which the module system loads on the first read, so
// that ./mixed is not first loaded by a `require`, whose result Hermes caches
// again once the module has loaded.
import {seen} from './mixed-barrel';
import {setHook} from './mixed-hook';
import {read} from './mixed-reader';

// Reads the default import of ./mixed while ./mixed is loading, which no
// import cycle is needed for.
setHook(read);

export function readAll(): Array<?string> {
  return [seen, read()];
}
