/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict-local
 * @format
 */

import {promises as fsPromises} from 'node:fs';

export type DirectoryIdentity = Readonly<{
  dev: bigint,
  ino: bigint,
  birthtimeNs: bigint,
}>;

/**
 * The identity of the directory at `absolutePath`, or null if there is none,
 * i.e. the path is missing, is not a directory, or can't be read. A directory
 * that is deleted and recreated, or replaced by another, has a new identity.
 *
 * Inode numbers are reused, e.g. on ext4 a directory recreated straight away
 * usually has the same one, so the identity includes the birth time. On Linux,
 * Node reads it with statx. Where statx is unavailable, e.g. under some seccomp
 * profiles, Node reports the change time instead, so a directory's identity
 * also changes when its entries do.
 */
export async function getDirectoryIdentity(
  absolutePath: string,
): Promise<?DirectoryIdentity> {
  let stats: BigIntStats;
  try {
    // Windows file IDs can exceed Number.MAX_SAFE_INTEGER, so compare them
    // exactly.
    stats = await statBigInt(absolutePath);
  } catch {
    return null;
  }
  if (!stats.isDirectory()) {
    return null;
  }
  return {dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs};
}

// Flow's Node types lack bigint stats.
type BigIntStats = interface {
  dev: bigint,
  ino: bigint,
  birthtimeNs: bigint,
  isDirectory(): boolean,
};

function statBigInt(absolutePath: string): Promise<BigIntStats> {
  // $FlowFixMe[extra-arg] Flow's Node types lack the `bigint` option.
  // $FlowFixMe[incompatible-type] Flow's Node types lack bigint stats.
  return fsPromises.stat(absolutePath, {bigint: true});
}

export function isSameDirectory(
  a: ?DirectoryIdentity,
  b: ?DirectoryIdentity,
): boolean {
  return (
    a != null &&
    b != null &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs
  );
}
