/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow
 * @format
 * @oncall react_native
 */

'use strict';

import type {ReportableEvent} from '../../lib/reporting';

const Metro = require('../../..');

jest.useRealTimers();
jest.setTimeout(60 * 1000);

const BUNDLE_URL = '/TestBundle.bundle?platform=ios&dev=true&minify=false';

test('runServer builds `server.unstable_prebundle` for later requests', async () => {
  const events: Array<ReportableEvent> = [];
  const done = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const config = Metro.mergeConfig(
    await Metro.loadConfig({config: require.resolve('../metro.config.js')}),
    {
      reporter: {
        update(event: ReportableEvent) {
          events.push(event);
          if (event.type === 'prebundling_done') {
            done.resolve();
          }
        },
      },
      server: {unstable_prebundle: [BUNDLE_URL]},
    },
  );
  const {httpServer} = await Metro.runServer(config, {
    onClose: () => closed.resolve(),
  });
  try {
    await done.promise;
    const builds = events.filter(
      event => event.type === 'bundle_build_started',
    );
    expect(builds).toEqual([expect.objectContaining({isPrebundle: true})]);

    // Fetch with {Connection: 'close'} so the server can close.
    const response = await fetch(
      `http://localhost:${httpServer.address().port}${BUNDLE_URL}`,
      {headers: {Connection: 'close'}},
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('TestBundle.js');
  } finally {
    httpServer.close();
    await closed.promise;
  }
});
