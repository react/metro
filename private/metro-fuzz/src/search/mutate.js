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
 * Byte-level mutations of an input. An input is a sequence of choices, so a
 * mutated byte is a different decision about some part of the scenario, and
 * an inserted or deleted run shifts the decisions after it.
 */
export default function mutate(
  input: Uint8Array,
  others: ReadonlyArray<Uint8Array>,
): Uint8Array {
  let bytes = Array.from(input);
  const count = 1 + randomInt(4);
  for (let i = 0; i < count; i++) {
    const at = randomInt(Math.max(1, bytes.length));
    switch (randomInt(7)) {
      case 0:
        // eslint-disable-next-line no-bitwise
        bytes[at] = (bytes[at] ?? 0) ^ (1 << randomInt(8));
        break;
      case 1:
        bytes[at] = randomInt(256);
        break;
      case 2:
        bytes[at] = randomInt(2) === 0 ? 0 : 255;
        break;
      case 3:
        bytes.splice(at, 0, ...randomBytes(1 + randomInt(16)));
        break;
      case 4:
        bytes.splice(at, 1 + randomInt(16));
        break;
      case 5: {
        const length = 1 + randomInt(32);
        const from = randomInt(Math.max(1, bytes.length));
        bytes.splice(at, 0, ...bytes.slice(from, from + length));
        break;
      }
      case 6: {
        // Splice with another input.
        if (others.length > 0) {
          const other = Array.from(others[randomInt(others.length)]);
          const cut = randomInt(Math.max(1, other.length));
          bytes = [...bytes.slice(0, at), ...other.slice(cut)];
        }
        break;
      }
    }
  }
  return new Uint8Array(bytes);
}

/** A uniformly random integer in [0, n), for n up to 2^32. */
export function randomInt(n: number): number {
  const limit = Math.floor(0x100000000 / n) * n;
  let value;
  do {
    value = crypto.randomBytes(4).readUInt32LE(0);
  } while (value >= limit);
  return value % n;
}

function randomBytes(n: number): Array<number> {
  return Array.from(crypto.randomBytes(n));
}
