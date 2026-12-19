/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 */

import {setHook} from './mixed-hook';
// $FlowFixMe[untyped-import] An untyped CommonJS file
import * as mixed from './mixed-late-marker';
import {read} from './mixed-late-marker-reader';

// Reads the default import of ./mixed-late-marker while it is loading.
setHook(read);

export function readAll(): Array<?string> {
  return [mixed.seen, read()];
}
