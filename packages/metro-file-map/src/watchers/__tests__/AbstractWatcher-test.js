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

import {AbstractWatcher} from '../AbstractWatcher';

const createWatcher = () =>
  new AbstractWatcher('/project', {ignored: null, included: null});

describe('AbstractWatcher', () => {
  test('drops errors raised after it has stopped', async () => {
    const watcher = createWatcher();
    await watcher.stopWatching();

    // With no listener left, this would otherwise throw.
    expect(() => watcher.emitError(new Error('in flight'))).not.toThrow();
  });
});
