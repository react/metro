/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

// A transformer that keeps the CPU busy for a while before returning an empty
// module.
const BUSY_MS = 200;

// Spin until both the wall clock and this thread's CPU time have advanced by
// BUSY_MS: on a loaded host, a wall-clock-only loop can be descheduled for most
// of its duration and use far less CPU time than the tests expect.
function cpuTimeUs() {
  const threadCpuUsage = Reflect.get(process, 'threadCpuUsage');
  const {user, system} =
    typeof threadCpuUsage === 'function'
      ? threadCpuUsage()
      : process.cpuUsage();
  return user + system;
}

module.exports = {
  transform: async () => {
    const until = Date.now() + BUSY_MS;
    const cpuUntil = cpuTimeUs() + BUSY_MS * 1000;
    let x = 0;
    while (Date.now() < until || cpuTimeUs() < cpuUntil) {
      x += Math.sqrt(x + 1);
    }
    return {
      dependencies: [],
      output: [
        {
          type: 'js/module',
          data: {
            code: String(x > 0),
            lineCount: 1,
            map: [],
            functionMap: null,
          },
        },
      ],
    };
  },
};
