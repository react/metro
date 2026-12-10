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

import crypto from 'node:crypto';

/**
 * The source of every random decision in a scenario.
 *
 * Decisions are drawn from a fixed byte string, so an input always decodes to
 * the same scenario, a byte-level mutation of an input is a structural change
 * to its scenario, and a failing input can be shrunk without knowing what it
 * encodes. Reading past the end yields zeros, and every kind of draw decodes 0
 * as its simplest outcome (the first option, `false`, the end of a list), so
 * shorter and smaller inputs decode to simpler scenarios.
 *
 * Each list element is recorded as a span of the bytes it was drawn from, so
 * the shrinker can delete or simplify whole elements.
 */
export type Span = Readonly<{start: number, end: number}>;

const MAX_INT_BYTES = 4;

export default class Choices {
  readonly #bytes: Uint8Array;
  #position: number = 0;
  readonly spans: Array<Span> = [];

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  static random(length: number): Uint8Array {
    return new Uint8Array(crypto.randomBytes(length));
  }

  /** How many bytes have been drawn, including any past the end. */
  position(): number {
    return this.#position;
  }

  /** An integer in [0, n). */
  int(n: number): number {
    if (n <= 1) {
      return 0;
    }
    let byteCount = 1;
    while (byteCount < MAX_INT_BYTES && 256 ** byteCount < n) {
      byteCount++;
    }
    let value = 0;
    for (let i = 0; i < byteCount; i++) {
      value = value * 256 + this.#nextByte();
    }
    return value % n;
  }

  /** `true` with probability `p`; a zero byte is always `false`. */
  chance(p: number): boolean {
    const byte = this.#nextByte();
    return byte !== 0 && byte >= Math.round(256 * (1 - p));
  }

  pick<T>(options: ReadonlyArray<T>): T {
    if (options.length === 0) {
      throw new Error('Cannot pick from an empty list');
    }
    return options[this.int(options.length)];
  }

  /** One of `options`, chosen in proportion to its weight. */
  weighted<T>(options: ReadonlyArray<[number, T]>): T {
    const total = options.reduce((sum, [weight]) => sum + weight, 0);
    let ticket = this.int(total);
    for (const [weight, value] of options) {
      if (ticket < weight) {
        return value;
      }
      ticket -= weight;
    }
    return options[options.length - 1][1];
  }

  /**
   * Up to `max` elements, each present with probability `p` given the one
   * before it.
   */
  list<T>(max: number, p: number, draw: () => T): Array<T> {
    const result = [];
    while (result.length < max) {
      const start = this.#position;
      if (!this.chance(p)) {
        break;
      }
      result.push(draw());
      this.spans.push({start, end: this.#position});
    }
    return result;
  }

  #nextByte(): number {
    const position = this.#position++;
    return position < this.#bytes.length ? this.#bytes[position] : 0;
  }
}
