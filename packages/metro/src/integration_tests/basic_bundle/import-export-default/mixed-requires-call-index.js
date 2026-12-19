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
// A namespace import, so that ./mixed-requires-call is first loaded by a
// helper and not by a `require`.
// $FlowFixMe[untyped-import] An untyped CommonJS file
import * as target from './mixed-requires-call';
import {read} from './mixed-requires-call-reader';

// Reads the default import of ./mixed-requires-call while it is loading.
setHook(read);

export function readAll(): Array<string> {
  return [target.default(), read()];
}
