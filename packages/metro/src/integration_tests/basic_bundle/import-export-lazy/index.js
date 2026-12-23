/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @flow strict
 */

'use strict';

import * as barrel from './barrel';
import {evaluated} from './log';

const keys: ReadonlyArray<string> = Object.keys(barrel);
const afterBarrel: Array<string> = [...evaluated];
const afterA: Array<string> = [barrel.a, ...evaluated];
const values: Array<string> = [barrel.defaultOfA, barrel.b, barrel.star];
const afterAll: Array<string> = [...evaluated];

export default {keys, afterBarrel, afterA, values, afterAll};
