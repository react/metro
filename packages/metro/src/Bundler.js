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

import type {TransformResultWithSource} from './DeltaBundler';
import type {ReleasedModules} from './DeltaBundler/types';
import type {TransformOptions} from './DeltaBundler/Worker';
import type {DynamicRoot} from './lib/dynamicRoots';
import type {ConfigT} from 'metro-config';
import type {ChangeEvent} from 'metro-file-map';
import type {
  FinalizedOutput,
  FinalizeOptions,
  ModuleSyntaxMeta,
} from 'metro-transform-worker';
import type EventEmitter from 'node:events';

import Transformer from './DeltaBundler/Transformer';
import DependencyGraph from './node-haste/DependencyGraph';
import nullthrows from 'nullthrows';

export type BundlerOptions = Readonly<{
  hasReducedPerformance?: boolean,
  watch?: boolean,
}>;

export default class Bundler {
  _depGraph: DependencyGraph;
  _initializedPromise: Promise<void>;
  _transformer: ?Transformer;

  constructor(config: ConfigT, options?: BundlerOptions) {
    this._depGraph = new DependencyGraph(config, options);

    this._initializedPromise = this._depGraph
      .ready()
      .then(() => {
        config.reporter.update({type: 'transformer_load_started'});
        this._transformer = new Transformer(config, {
          getDynamicRoots: () => this._depGraph.getDynamicRoots(),
          getOrComputeSha1: filePath =>
            this._depGraph.getOrComputeSha1(filePath),
        });
        config.reporter.update({type: 'transformer_load_done'});
      })
      .catch(error => {
        console.error('Failed to construct transformer: ', error);
        config.reporter.update({
          type: 'transformer_load_failed',
          error,
        });
        throw error;
      });

    // Observe initialization failures immediately so callers can await the
    // original promise later without triggering an unhandled rejection.
    this._initializedPromise.catch(() => {});
  }

  getWatcher(): EventEmitter {
    return this._depGraph.getWatcher();
  }

  /**
   * See `DependencyGraph.unstable_getInvalidatedModules`.
   */
  unstable_getInvalidatedModules(
    changeEvent: ChangeEvent,
  ): ?ReadonlySet<string> {
    return this._depGraph.unstable_getInvalidatedModules(changeEvent);
  }

  async end(): Promise<void> {
    // Initialization errors are surfaced by ready() and the reporter, and
    // shouldn't prevent teardown of whatever was started.
    await this._initializedPromise.catch(() => {});

    try {
      await this._transformer?.end();
    } finally {
      await this._depGraph.end();
    }
  }

  /**
   * Roots held by the file map in addition to `projectRoot` and
   * `watchFolders`. Empty until the dependency graph is ready.
   */
  getDynamicRoots(): ReadonlyArray<DynamicRoot> {
    return this._depGraph.getDynamicRoots();
  }

  async getDependencyGraph(): Promise<DependencyGraph> {
    await this.ready();

    return this._depGraph;
  }

  async transformFile(
    filePath: string,
    transformOptions: TransformOptions,
    /** Optionally provide the file contents, this can be used to provide virtual contents for a file. */
    fileBuffer?: Buffer,
  ): Promise<TransformResultWithSource<>> {
    // We need to be sure that the DependencyGraph has been initialized.
    // TODO: Remove this ugly hack!
    await this.ready();

    return nullthrows(this._transformer).transformFile(
      filePath,
      transformOptions,
      fileBuffer,
    );
  }

  async finalizeModule(
    transformResultKey: string,
    code: string,
    moduleSyntax: ModuleSyntaxMeta,
    options: FinalizeOptions,
  ): Promise<FinalizedOutput> {
    await this.ready();
    return nullthrows(this._transformer).finalizeModule(
      transformResultKey,
      code,
      moduleSyntax,
      options,
    );
  }

  /**
   * Drops the shared transform results of released modules that no graph
   * holds any more. See `transformer.unstable_shareTransformResults`.
   */
  releaseSharedTransformResults(released: ReleasedModules<>): void {
    this._transformer?.releaseSharedResults(released);
  }

  // Waits for the bundler to become ready.
  async ready(): Promise<void> {
    await this._initializedPromise;
  }
}
