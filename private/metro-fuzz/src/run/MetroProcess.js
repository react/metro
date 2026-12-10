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

import type {HostMessage} from './host';
import type {ServerRole} from './metroConfig';

import {metroEnvironment} from './metroConfig';
import {fork} from 'node:child_process';
import path from 'node:path';

const OUTPUT_LIMIT = 64 * 1024;
const TERMINAL_OUTPUT_LIMIT = 1024 * 1024;
const SIGTERM_GRACE_MS = 10_000;

export type ProcessEvent =
  | Readonly<{kind: 'crash', error: string}>
  | Readonly<{kind: 'startup-failed', error: string}>
  | Readonly<{kind: 'unexpected-exit', code: ?number, signal: ?string}>
  | Readonly<{kind: 'reporter', event: {readonly type: string, ...}}>;

/**
 * One Metro server in a child process (see `host.js`), so that it can be
 * killed, can crash without taking the fuzzer with it, and has its own
 * memory and output.
 */
export default class MetroProcess {
  readonly label: string;
  readonly events: Array<ProcessEvent> = [];
  #child: ?child_process$ChildProcessTyped<
    null,
    stream$Readable,
    stream$Readable,
  > = null;
  #port: ?number = null;
  #ready: Promise<number>;
  #exited: Promise<void> = Promise.resolve();
  #expectingExit: boolean = false;
  #output: string = '';
  #terminalOutput: string = '';
  #initializeError: ?string = null;

  constructor(label: string) {
    this.label = label;
    this.#ready = Promise.reject(new Error('Not started'));
    this.#ready.catch(() => {});
  }

  start(workspaceRoot: string, role: ServerRole): void {
    this.#expectingExit = false;
    this.#port = null;
    this.#initializeError = null;
    const child = fork(path.join(__dirname, 'host-entry.js'), [], {
      env: {
        ...process.env,
        ...metroEnvironment(),
        // Output that isn't a terminal has no styling.
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        METRO_FUZZ_HOST_OPTIONS: JSON.stringify({workspaceRoot, role}),
      },
      execArgv: [] as Array<string>,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.#child = child;
    // E.g. EPIPE, when a message is sent to a process that has just exited.
    child.on('error', () => {});
    // Decoded as a stream, so that characters split between chunks survive.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const onOutput = (chunk: string) => {
      if (this.#output.length < OUTPUT_LIMIT) {
        this.#output += chunk;
      }
    };
    child.stdout?.on('data', (chunk: string) => {
      onOutput(chunk);
      if (this.#terminalOutput.length < TERMINAL_OUTPUT_LIMIT) {
        this.#terminalOutput += chunk;
      }
    });
    child.stderr?.on('data', onOutput);

    this.#ready = new Promise((resolve, reject) => {
      child.on('message', (message: HostMessage) => {
        switch (message.type) {
          case 'ready':
            this.#port = message.port;
            resolve(message.port);
            break;
          case 'startup-failed':
            // The process exits next, as it should.
            this.#expectingExit = true;
            this.events.push({kind: 'startup-failed', error: message.error});
            reject(new Error(message.error));
            break;
          case 'crash':
            this.events.push({kind: 'crash', error: message.error});
            // The process exits next, which the crash already accounts for.
            this.#expectingExit = true;
            break;
          case 'event':
            this.events.push({kind: 'reporter', event: message.event});
            if (message.event.type === 'initialize_failed') {
              this.#initializeError = String(message.event.error ?? 'unknown');
            }
            break;
        }
      });
      this.#exited = new Promise(resolveExit => {
        child.on('exit', (code, signal) => {
          if (this.#child === child) {
            this.#child = null;
            this.#port = null;
          }
          if (!this.#expectingExit && code !== 0) {
            this.events.push({kind: 'unexpected-exit', code, signal});
          }
          reject(
            new Error(`exited before it was ready (${String(signal ?? code)})`),
          );
          resolveExit();
        });
      });
    });
    this.#ready.catch(() => {});
  }

  /** Resolves with the server's port once it is listening. */
  ready(): Promise<number> {
    return this.#ready;
  }

  port(): ?number {
    return this.#port;
  }

  /**
   * Why the server's bundler failed to initialize, if it did. The server
   * still listens, but can build nothing.
   */
  initializeError(): ?string {
    return this.#initializeError;
  }

  isRunning(): boolean {
    return this.#child != null;
  }

  output(): string {
    return this.#output;
  }

  /** What the server has written to stdout, which is its terminal. */
  terminalOutput(): string {
    return this.#terminalOutput;
  }

  async kill(signal: 'SIGKILL' | 'SIGTERM'): Promise<void> {
    const child = this.#child;
    if (child == null) {
      return;
    }
    this.#expectingExit = true;
    child.kill(signal);
    // The server stops on SIGTERM, which may never finish.
    if (signal !== 'SIGKILL' && !(await this.#exitsWithin(SIGTERM_GRACE_MS))) {
      child.kill('SIGKILL');
    }
    await this.#exited;
  }

  /**
   * Asks the server to close, as `runServer`'s caller would, and waits for
   * the process to exit. Returns `false` if it had to be killed instead.
   */
  async stop(timeoutMs: number): Promise<boolean> {
    const child = this.#child;
    if (child == null) {
      return true;
    }
    this.#expectingExit = true;
    if (child.connected) {
      child.send({type: 'stop'}, () => {});
    } else {
      child.kill('SIGTERM');
    }
    const exitedInTime = await this.#exitsWithin(timeoutMs);
    if (!exitedInTime) {
      child.kill('SIGKILL');
      await this.#exited;
    }
    return exitedInTime;
  }

  async #exitsWithin(timeoutMs: number): Promise<boolean> {
    let timer;
    const exited = await Promise.race([
      this.#exited.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return exited;
  }
}
