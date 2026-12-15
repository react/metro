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

import * as jscSafeUrl from 'jsc-safe-url';

/**
 * Applies `server.rewriteRequestUrl` to a client-supplied bundle URL, which
 * may be in JSC-safe form (e.g. a bundle's `Content-Location`, used by clients
 * as the source URL). `rewriteRequestUrl` expects a normal URL, and so does
 * everything that parses its result, so the URL is normalized both before and
 * after the rewrite.
 */
export default function rewriteAndNormalizeRequestUrl(
  requestUrl: string,
  rewriteRequestUrl: (url: string) => string,
): string {
  return jscSafeUrl.toNormalUrl(
    rewriteRequestUrl(jscSafeUrl.toNormalUrl(requestUrl)),
  );
}
