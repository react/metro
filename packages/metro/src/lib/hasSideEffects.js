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

'use strict';

// $FlowFixMe[untyped-import] micromatch is used for glob matching in sideEffects patterns.
import micromatch from 'micromatch';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Build a `(modulePath) => boolean` function that reads sideEffects from
 * each module's nearest package.json (with an in-process cache).
 */
export function buildHasSideEffectsFn(): (modulePath: string) => boolean {
  const dirToInfo: Map<string, {sideEffects: unknown, root: string} | null> =
    new Map();

  function lookupDir(dir: string): {sideEffects: unknown, root: string} | null {
    if (dirToInfo.has(dir)) {
      return dirToInfo.get(dir) ?? null;
    }
    // Match DependencyGraph's package boundary for unmanifested dependencies.
    if (path.basename(dir) === 'node_modules') {
      return null;
    }
    const pkgJsonPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      let sideEffects: unknown = undefined;
      try {
        sideEffects = JSON.parse(
          fs.readFileSync(pkgJsonPath, 'utf8'),
        ).sideEffects;
      } catch {}
      const info = {sideEffects, root: dir};
      dirToInfo.set(dir, info);
      return info;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      dirToInfo.set(dir, null);
      return null;
    }
    const result = lookupDir(parent);
    dirToInfo.set(dir, result);
    return result;
  }

  return (modulePath: string): boolean => {
    const info = lookupDir(path.dirname(modulePath));
    return (
      info == null || hasSideEffects(modulePath, info.sideEffects, info.root)
    );
  };
}

/**
 * Determines whether a module has side effects based on the `sideEffects`
 * field from its package.json.
 *
 * - `undefined` / `true`  → assume side effects (conservative default)
 * - `false`               → entire package is side-effect-free
 * - `Array<string>`       → glob patterns of files that have side effects
 *
 * @param modulePath  Absolute path to the module file.
 * @param sideEffects The value of the `sideEffects` field (from package.json).
 * @param packageRoot Absolute path to the directory containing package.json.
 */
export default function hasSideEffects(
  modulePath: string,
  sideEffects: unknown,
  packageRoot: string,
): boolean {
  if (typeof sideEffects === 'boolean') {
    return sideEffects;
  }
  if (!Array.isArray(sideEffects)) {
    return true;
  }
  const relativePath = path
    .relative(packageRoot, modulePath)
    .split(path.sep)
    .join('/');
  for (const pattern of sideEffects) {
    if (typeof pattern !== 'string' || pattern.length === 0) {
      return true;
    }
    try {
      // A slashless pattern is shorthand for **/<pattern>. A leading ./
      // counts as a slash and anchors the pattern to the package root.
      if (
        micromatch.isMatch(relativePath, pattern, {
          basename: !pattern.includes('/'),
          dot: true,
        })
      ) {
        return true;
      }
    } catch {
      // An invalid glob is not evidence that a module can be discarded.
      return true;
    }
  }
  return false;
}
