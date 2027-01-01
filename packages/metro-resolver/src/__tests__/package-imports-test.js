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

import * as Resolver from '../index';
import {
  createPackageAccessors,
  createResolutionContext,
  posixToSystemPath as p,
} from './utils';

// Implementation of PACKAGE_IMPORTS_RESOLVE described in https://nodejs.org/api/esm.html
describe('subpath imports resolution support', () => {
  const baseContext = {
    ...createResolutionContext({
      [p('/root/src/main.js')]: '',
      [p('/root/node_modules/test-pkg/package.json')]: '',
      [p('/root/node_modules/test-pkg/index.js')]: '',
      [p('/root/node_modules/test-pkg/index-main.js')]: '',
      [p('/root/node_modules/test-pkg/symlink.js')]: {
        realPath: p('/root/node_modules/test-pkg/symlink-target.js'),
      },
    }),
    originModulePath: p('/root/src/main.js'),
  };

  test('"imports" subpath that maps directly to a file', () => {
    const context = {
      ...baseContext,
      ...createPackageAccessors({
        [p('/root/node_modules/test-pkg/package.json')]: {
          main: 'index-main.js',
          imports: {
            '#foo': './index.js',
          },
        },
      }),
      originModulePath: p('/root/node_modules/test-pkg/lib/foo.js'),
    };

    expect(Resolver.resolve(context, '#foo', null)).toEqual({
      type: 'sourceFile',
      filePath: p('/root/node_modules/test-pkg/index.js'),
    });
  });
});

describe('import subpath patterns resolution support', () => {
  const baseContext = {
    ...createResolutionContext({
      [p('/root/src/main.js')]: '',
      [p('/root/node_modules/test-pkg/package.json')]: JSON.stringify({
        name: 'test-pkg',
        main: 'index.js',
        imports: {
          '#features/*': './src/features/*.js',
        },
      }),
      [p('/root/node_modules/test-pkg/src/index.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/foo.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/foo.js.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/bar/Bar.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/baz.native.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/$price.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/$$price.js')]: '',
      [p('/root/node_modules/test-pkg/src/features/a$&b.js')]: '',
    }),
    originModulePath: p('/root/node_modules/test-pkg/src/index.js'),
  };

  test('resolving subpath patterns in "imports" matching import specifier', () => {
    expect(Resolver.resolve(baseContext, '#features/foo', null)).toEqual({
      type: 'sourceFile',
      filePath: p('/root/node_modules/test-pkg/src/features/foo.js'),
    });

    expect(Resolver.resolve(baseContext, '#features/foo.js', null)).toEqual({
      type: 'sourceFile',
      filePath: p('/root/node_modules/test-pkg/src/features/foo.js.js'),
    });
  });

  test('exact subpath with a null or unmatched target does not fall back to a pattern', () => {
    const logWarning = jest.fn();
    const context = {
      ...createResolutionContext({
        [p('/root/node_modules/test-pkg/package.json')]: JSON.stringify({
          name: 'test-pkg',
          imports: {
            '#features/*': './src/features/*.js',
            '#features/foo': null,
            '#features/bar': {browser: './src/features/bar.web.js'},
          },
        }),
        [p('/root/node_modules/test-pkg/src/index.js')]: '',
        [p('/root/node_modules/test-pkg/src/features/foo.js')]: '',
        [p('/root/node_modules/test-pkg/src/features/bar.js')]: '',
      }),
      originModulePath: p('/root/node_modules/test-pkg/src/index.js'),
      unstable_logWarning: logWarning,
    };

    expect(() => Resolver.resolve(context, '#features/foo', null)).toThrow();
    expect(() => Resolver.resolve(context, '#features/bar', null)).toThrow();
    expect(logWarning).toHaveBeenCalledTimes(2);
  });

  test.each(['$price', '$$price', 'a$&b'])(
    'inserts a match containing "$" literally: %s',
    name => {
      expect(Resolver.resolve(baseContext, `#features/${name}`, null)).toEqual({
        type: 'sourceFile',
        filePath: p(`/root/node_modules/test-pkg/src/features/${name}.js`),
      });
    },
  );
});

describe('import subpath conditional imports resolution', () => {
  const baseContext = {
    ...createResolutionContext({
      [p('/root/src/main.js')]: '',
      [p('/root/node_modules/test-pkg/package.json')]: JSON.stringify({
        name: 'test-pkg',
        main: 'index.js',
        imports: {
          '#foo': {
            development: './lib/foo-dev.js',
            'react-native': {
              import: './lib/foo-react-native.mjs',
              require: './lib/foo-react-native.cjs',
              default: './lib/foo-react-native.js',
            },
            browser: './lib/foo-browser.js',
            import: './lib/foo-module.mjs',
            require: './lib/foo-require.cjs',
            default: './lib/foo.js',
          },
        },
      }),
      [p('/root/node_modules/test-pkg/index.js')]: '',
      [p('/root/node_modules/test-pkg/lib/foo.js')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-require.cjs')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-module.mjs')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-dev.js')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-browser.js')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-react-native.cjs')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-react-native.mjs')]: '',
      [p('/root/node_modules/test-pkg/lib/foo-react-native.js')]: '',
      [p('/root/node_modules/test-pkg/lib/foo.web.js')]: '',
    }),
    originModulePath: p('/root/node_modules/test-pkg/src/index.js'),
  };

  test('resolving imports subpath with conditions', () => {
    const context = {
      ...baseContext,
      unstable_conditionNames: ['react-native'],
    };

    expect(
      Resolver.resolve({...context, isESMImport: false}, '#foo', null),
    ).toEqual({
      type: 'sourceFile',
      filePath: p('/root/node_modules/test-pkg/lib/foo-react-native.cjs'),
    });

    expect(
      Resolver.resolve({...context, isESMImport: true}, '#foo', null),
    ).toEqual({
      type: 'sourceFile',
      filePath: p('/root/node_modules/test-pkg/lib/foo-react-native.mjs'),
    });
  });

  test.each([
    [
      'unmatched condition',
      {require: './lib/foo.js'},
      {browser: './lib/foo-browser.js'},
    ],
    ['empty condition object', {require: './lib/foo.js'}, {}],
    [
      'nested unmatched condition',
      {require: './lib/foo.js'},
      {require: {browser: './lib/foo-browser.js'}},
    ],
    [
      'unmatched condition',
      {default: './lib/foo.js'},
      {browser: './lib/foo-browser.js'},
    ],
    ['empty condition object', {default: './lib/foo.js'}, {}],
    [
      'nested unmatched condition',
      {default: './lib/foo.js'},
      {require: {browser: './lib/foo-browser.js'}},
    ],
  ])(
    'should continue parent conditions after %s to %p',
    (_, fallback, nestedConditions) => {
      const logWarning = jest.fn();
      const context = {
        ...baseContext,
        ...createPackageAccessors({
          [p('/root/node_modules/test-pkg/package.json')]: {
            imports: {
              '#foo': {
                'react-native': nestedConditions,
                ...fallback,
              },
            },
          },
        }),
        unstable_conditionNames: ['react-native'],
        unstable_logWarning: logWarning,
      };

      expect(Resolver.resolve(context, '#foo', null)).toEqual({
        type: 'sourceFile',
        filePath: p('/root/node_modules/test-pkg/lib/foo.js'),
      });
      expect(logWarning).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['null', null, 'no match was resolved'],
    ['invalid', 'invalid-target', 'invalid package.json configuration'],
    ['numeric', 42, 'invalid package.json configuration'],
    ['boolean', false, 'invalid package.json configuration'],
    ['empty array', [], 'no match was resolved'],
  ])(
    'should not continue parent conditions after a %s target',
    (_, target, warning) => {
      const logWarning = jest.fn();
      const context = {
        ...baseContext,
        ...createPackageAccessors({
          [p('/root/node_modules/test-pkg/package.json')]: JSON.stringify({
            imports: {
              '#foo': {
                'react-native': {require: target},
                default: './lib/foo.js',
              },
            },
          }),
        }),
        unstable_conditionNames: ['react-native'],
        unstable_logWarning: logWarning,
      };

      expect(() => Resolver.resolve(context, '#foo', null)).toThrow();
      expect(logWarning).toHaveBeenCalledTimes(1);
      expect(logWarning.mock.calls[0][0]).toContain(warning);
    },
  );
});
