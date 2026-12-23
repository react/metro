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

import cjs, * as cjsNamespace from './cjs';
import marked, * as markedNamespace from './cjs-marked';
import {readDefault, whileLoading} from './cycle-a';
import esm, * as esmNamespace from './esm';

const observed: {[key: string]: {[key: string]: unknown}} = {
  cjs: {
    default: cjs,
    isMarked: '__esModule' in cjs,
    namespaceKeys: Object.keys(cjsNamespace),
  },
  cycle: {
    afterLoading: readDefault(),
    whileLoading,
  },
  esm: {
    default: esm,
    descriptor: Object.getOwnPropertyDescriptor(esmNamespace, '__esModule'),
    namespaceKeys: Object.keys(esmNamespace),
  },
  marked: {
    default: marked,
    descriptor: Object.getOwnPropertyDescriptor(markedNamespace, '__esModule'),
  },
};

export default observed;
