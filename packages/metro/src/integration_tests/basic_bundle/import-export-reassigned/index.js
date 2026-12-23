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

import {count, increment, named} from './barrel';
import {count as reexportedWhileLoading} from './loading';

increment();

export default [named, count, reexportedWhileLoading] as Array<number>;
