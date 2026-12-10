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

import {main} from '../main';
import fuzz from '../search/fuzz';

jest.mock('../search/fuzz');

test.each([
  ['--jobs', 'abc'],
  ['--jobs', '0'],
  ['--jobs', '1.5'],
  ['--duration', '1h'],
  ['--duration', 'Infinity'],
  ['--duration', '0'],
  ['--shrink-runs', '-1'],
  ['--shrink-runs', 'abc'],
])(
  'rejects invalid %s value %s before starting a campaign',
  async (flag, value) => {
    const stderr = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      expect(await main(['fuzz', `${flag}=${value}`])).toBe(2);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(flag));
      expect(fuzz).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }
  },
);
