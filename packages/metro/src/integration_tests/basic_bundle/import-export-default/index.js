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

import cjs from './cjs';
import {check} from './cycle-a';
import esm, {update} from './esm';

const before: string = esm;
update();
const after: string = esm;
const cycle: string = check();

// A re-export, which also calls an import helper with extra arguments.
export {update} from './esm';

export default {after, before, cjs, cycle};
