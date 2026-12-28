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

import TerminalReporter from '../TerminalReporter';
import {stripVTControlCharacters} from 'node:util';

describe('TerminalReporter', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('updates the bundle transform progress status at most every 100ms', () => {
    const terminal = {log: jest.fn(), status: jest.fn()};
    const reporter = new TerminalReporter(terminal as $FlowFixMe);
    const progress = (transformedFileCount: number) =>
      reporter.update({
        buildID: 'build-1',
        type: 'bundle_transform_progressed',
        transformedFileCount,
        totalFileCount: 10,
      });
    reporter.update({
      buildID: 'build-1',
      bundleDetails: {
        bundleType: 'bundle',
        customResolverOptions: {},
        customTransformOptions: {},
        dev: true,
        entryFile: 'foo/bar.js',
        minify: false,
        platform: null,
      },
      type: 'bundle_build_started',
    });
    progress(1);
    progress(2);
    expect(terminal.status).toHaveBeenCalledTimes(2);
    expect(terminal.status.mock.calls[1][0]).toContain('(1/10)');
    jest.advanceTimersByTime(100);
    progress(3);
    expect(terminal.status).toHaveBeenCalledTimes(3);
    expect(terminal.status.mock.calls[2][0]).toContain('(3/10)');
  });

  describe('prebundles', () => {
    const startPrebundle = (reporter: TerminalReporter) =>
      reporter.update({
        buildID: 'build-1',
        bundleDetails: {
          bundleType: 'bundle',
          customResolverOptions: {},
          customTransformOptions: {},
          dev: true,
          entryFile: 'foo/bar.js',
          minify: false,
          platform: null,
        },
        isPrebundle: true,
        type: 'bundle_build_started',
      });

    test('shows a prebundle in progress', () => {
      const terminal = {log: jest.fn(), status: jest.fn()};
      const reporter = new TerminalReporter(terminal as $FlowFixMe);
      startPrebundle(reporter);
      expect(terminal.status.mock.calls[0][0]).toContain('PREBUNDLE');
      expect(terminal.status.mock.calls[0][0]).toContain('bar.js');
    });

    test('shows a paused prebundle until it resumes', () => {
      const terminal = {log: jest.fn(), status: jest.fn()};
      const reporter = new TerminalReporter(terminal as $FlowFixMe);
      startPrebundle(reporter);
      reporter.update({buildID: 'build-1', type: 'prebundle_paused'});
      expect(
        stripVTControlCharacters(terminal.status.mock.calls[1][0]),
      ).toContain(' PREBUNDLE   PAUSED ');
      reporter.update({buildID: 'build-1', type: 'prebundle_resumed'});
      expect(terminal.status.mock.calls[2][0]).toContain(' PREBUNDLE ');
      expect(terminal.status.mock.calls[2][0]).not.toContain('PAUSED');
      expect(terminal.log).not.toHaveBeenCalled();
    });

    test('drops the paused tag when a paused prebundle finishes', () => {
      const terminal = {log: jest.fn(), status: jest.fn()};
      const reporter = new TerminalReporter(terminal as $FlowFixMe);
      startPrebundle(reporter);
      reporter.update({buildID: 'build-1', type: 'prebundle_paused'});
      reporter.update({buildID: 'build-1', type: 'bundle_build_done'});
      expect(terminal.log.mock.calls[0][0]).toContain(' PREBUNDLE ');
      expect(terminal.log.mock.calls[0][0]).not.toContain('PAUSED');
    });

    test('continues an upgraded prebundle as its request', () => {
      const terminal = {log: jest.fn(), status: jest.fn()};
      const reporter = new TerminalReporter(terminal as $FlowFixMe);
      startPrebundle(reporter);
      reporter.update({
        buildID: 'build-1',
        type: 'bundle_transform_progressed',
        transformedFileCount: 9,
        totalFileCount: 10,
      });
      reporter.update({
        buildID: 'build-2',
        bundleDetails: {
          bundleType: 'bundle',
          customResolverOptions: {},
          customTransformOptions: {},
          dev: true,
          entryFile: 'foo/bar.js',
          minify: false,
          platform: null,
        },
        type: 'bundle_build_started',
      });
      reporter.update({
        buildID: 'build-1',
        requestBuildID: 'build-2',
        type: 'prebundle_upgraded',
      });
      expect(terminal.log).not.toHaveBeenCalled();
      const status = terminal.status.mock.calls[3][0];
      expect(status).not.toContain('PREBUNDLE');
      expect(status).toContain('BUNDLE');
      expect(status).toContain('81% ');
      expect(status).toContain('(9/10)');
    });
  });
});
