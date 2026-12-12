/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

'use strict';

// Used by both the bundle prelude and standalone module factories. Each
// barrel needs its own ambiguity table, shared across all of its star sources.
export const exportAllBody = `
    if (source == null) return;
    function origin(module, name) {
      var seen = [];
      while (module != null) {
        var descriptor = Object.getOwnPropertyDescriptor(module, name);
        var getter = descriptor && descriptor.get;
        if (!getter || !getter.__metroBinding || seen.indexOf(getter) !== -1) break;
        seen.push(getter);
        module = getter.__metroBinding[0];
        name = getter.__metroBinding[1];
      }
      return [module, name];
    }
    Object.keys(source).forEach(function(key) {
      if (key === "default" || key === "__esModule" || AMBIGUOUS[key]) return;
      var previous = Object.getOwnPropertyDescriptor(exports, key);
      if (previous) {
        if (!previous.get || !previous.get.__metroStar) return;
        var left = origin(exports, key);
        var right = origin(source, key);
        if (left[0] !== right[0] || left[1] !== right[1]) {
          delete exports[key];
          AMBIGUOUS[key] = true;
        }
        return;
      }
      function read() { return source[key]; }
      read.__metroStar = true;
      read.__metroBinding = [source, key];
      Object.defineProperty(exports, key, {
        configurable: true,
        enumerable: true,
        get: read
      });
    });
`;

export default `function(exports){var AMBIGUOUS=Object.create(null);return function(source){${exportAllBody}}}`;
