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

import type {ServerRole} from './metroConfig';
import type {ReportableEvent} from 'metro';

import {serverOverrides} from './metroConfig';
import {loadConfig, mergeConfig, runServer} from 'metro';
import {Terminal} from 'metro-core';
import TerminalReporter from 'metro/private/lib/TerminalReporter';
import path from 'node:path';
import {setTimeout as setNodeTimeout} from 'node:timers';

export type HostOptions = Readonly<{
  workspaceRoot: string,
  role: ServerRole,
}>;

export type HostMessage =
  | Readonly<{type: 'ready', port: number}>
  | Readonly<{type: 'startup-failed', error: string}>
  | Readonly<{
      type: 'event',
      event: {readonly type: string, readonly error?: unknown, ...},
    }>
  | Readonly<{type: 'crash', error: string}>;

// Reporter events about failures, forwarded to the runner.
const FORWARDED_EVENTS = new Set([
  'initialize_failed',
  'bundle_build_failed',
  'bundling_error',
  'cache_read_error',
  'cache_write_error',
  'hmr_client_error',
  'transformer_load_failed',
  'watcher_health_check_result',
  'watcher_status',
  'client_log',
]);

/**
 * Runs one Metro server in this process, for the runner in the parent
 * process to make requests to. Started by `host-entry.js`.
 */
export async function main(): Promise<void> {
  const options: HostOptions = JSON.parse(
    process.env.METRO_FUZZ_HOST_OPTIONS ?? '{}',
  );
  const send = (message: HostMessage) => {
    process.send?.(message);
  };

  // Node would print these and exit; the runner needs to know why.
  const onFatal = (error: unknown) => {
    send({type: 'crash', error: describe(error)});
    process.exitCode = 70;
    setTimeout(() => process.exit(70), 100);
  };
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);

  // Metro's own terminal output, on stdout, which the runner reads.
  const terminalReporter =
    options.role.kind === 'subject' && options.role.options.terminal
      ? new TerminalReporter(new Terminal(process.stdout))
      : null;
  const reporter = {
    update(event: ReportableEvent): void {
      if (FORWARDED_EVENTS.has(event.type)) {
        send({type: 'event', event: serializeEvent(event)});
      }
      terminalReporter?.update(event);
    },
  };

  let httpServer;
  try {
    const projectRoot = path.join(options.workspaceRoot, 'project');
    const config = await loadConfig({
      config: path.join(projectRoot, 'metro.config.js'),
      cwd: projectRoot,
    });
    const merged = mergeConfig(
      config,
      serverOverrides(options.workspaceRoot, options.role),
      {reporter, server: {port: 0}},
    );
    ({httpServer} = await runServer(merged, {
      host: '127.0.0.1',
      watch: options.role.kind === 'subject',
      waitForBundler: true,
    }));
  } catch (error: unknown) {
    send({type: 'startup-failed', error: describe(error)});
    process.exitCode = 1;
    return;
  }

  const address = httpServer.address();
  send({
    type: 'ready',
    port: typeof address === 'object' && address != null ? address.port : 0,
  });

  let closed = false;
  httpServer.on('close', () => {
    closed = true;
  });
  let stopping = false;
  // The runner is gone, so nothing will ask this server to stop.
  process.on('disconnect', () => {
    if (!stopping) {
      process.exit(0);
    }
  });
  const stop = () => {
    stopping = true;
    httpServer.close();
    // Connections the server keeps alive must not hold the process open.
    httpServer.closeAllConnections?.();
    process.disconnect?.();
    // If something still holds the process open, say whether it is the
    // server.
    setNodeTimeout(() => {
      process.stderr.write(
        `Still running 5s after closing the server, whose 'close' event ${
          closed ? 'fired' : 'did not fire'
        }\n`,
      );
    }, 5000).unref();
  };
  process.on('message', message => {
    if (message?.type === 'stop') {
      stop();
    }
  });
  process.on('SIGTERM', stop);
}

function serializeEvent(event: ReportableEvent): {
  readonly type: string,
  readonly error?: unknown,
  ...
} {
  return JSON.parse(
    JSON.stringify(event, (key, value) =>
      value instanceof Error ? describe(value) : value,
    ),
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}\n${error.stack ?? ''}`;
  }
  return String(error);
}
