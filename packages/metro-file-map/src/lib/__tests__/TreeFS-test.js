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

import type {
  CanonicalPath,
  FileData,
  FileMetadata,
  FileSystemListener,
} from '../../flow-types';
import type TreeFSType from '../TreeFS';
import typeof * as PathModule from 'node:path';

import H from '../../constants';

const emptyObservations = () => ({
  content: new Set<CanonicalPath>(),
  existence: new Set<CanonicalPath>(),
});

let mockPathModule;
jest.mock('node:path', () => mockPathModule);

describe.each([['win32'], ['posix']])('TreeFS on %s', platform => {
  // Convenience function to write paths with posix separators but convert them
  // to system separators
  const p: (filePath: string) => string = filePath =>
    platform === 'win32'
      ? filePath.replace(/\//g, '\\').replace(/^\\/, 'C:\\')
      : filePath;

  let tfs: TreeFSType;
  let TreeFS: Class<TreeFSType>;

  // Observations are recorded as canonical (root-relative) paths. Test tables
  // below are written as absolute paths for readability, and converted here.
  const canonicalTo =
    (rootDir: string) =>
    (absolutePath: string): CanonicalPath =>
      mockPathModule.relative(rootDir, absolutePath);
  const canonical = (absolutePath: string) =>
    canonicalTo(p('/project'))(absolutePath);

  beforeEach(() => {
    jest.resetModules();
    mockPathModule = jest.requireActual<{}>('path')[platform];
    TreeFS = require('../TreeFS').default;
    tfs = new TreeFS({
      rootDir: p('/project'),
      files: new Map<CanonicalPath, FileMetadata>([
        [p('foo/another.js'), [123, 2, 0, null, 0, 'another']],
        [p('foo/owndir'), [0, 0, 0, null, 'foo', null]],
        [p('foo/link-to-bar.js'), [0, 0, 0, null, 'bar.js', null]],
        [p('foo/link-to-another.js'), [0, 0, 0, null, 'foo/another.js', null]],
        [p('../outside/external.js'), [0, 0, 0, null, 0, null]],
        [p('bar.js'), [234, 3, 0, null, 0, 'bar']],
        [p('link-to-foo'), [456, 0, 0, null, 'foo', null]],
        [p('abs-link-out'), [456, 0, 0, null, '../outside', null]],
        [p('root'), [0, 0, 0, null, '..', null]],
        [p('link-to-nowhere'), [123, 0, 0, null, 'nowhere', null]],
        [p('link-to-self'), [123, 0, 0, null, 'link-to-self', null]],
        [p('link-cycle-1'), [123, 0, 0, null, 'link-cycle-2', null]],
        [p('link-cycle-2'), [123, 0, 0, null, 'link-cycle-1', null]],
        [p('node_modules/pkg/a.js'), [123, 0, 0, null, 0, 'a']],
        [p('node_modules/pkg/package.json'), [123, 0, 0, null, 0, 'pkg']],
      ]),
      processFile: () => {
        throw new Error('Not implemented');
      },
    });
  });

  test('all files iterator returns all regular files by real path', () => {
    expect(tfs.getAllFiles().sort()).toEqual([
      p('/outside/external.js'),
      p('/project/bar.js'),
      p('/project/foo/another.js'),
      p('/project/node_modules/pkg/a.js'),
      p('/project/node_modules/pkg/package.json'),
    ]);
  });

  test.each([
    p('/outside/external.js'),
    p('/project/bar.js'),
    p('/project/foo/another.js'),
    p('/project/foo/link-to-another.js'),
    p('/project/link-to-foo/another.js'),
    p('/project/link-to-foo/link-to-another.js'),
    p('/project/root/outside/external.js'),
  ])('existence check passes for regular files via symlinks: %s', filePath => {
    expect(tfs.exists(filePath)).toBe(true);
  });

  test('existence check fails for directories, symlinks to directories, or symlinks to nowhere', () => {
    expect(tfs.exists(p('/project/foo'))).toBe(false);
    expect(tfs.exists(p('/project/link-to-foo'))).toBe(false);
    expect(tfs.exists(p('/project/link-to-nowhere'))).toBe(false);
  });

  test('traverses a snapshot deserialized in another realm', () => {
    // Under Jest, `node:v8` is a host module, so `deserialize` returns `Map`s
    // whose prototype is not the sandbox's `Map.prototype`.
    const {deserialize, serialize} = require('node:v8');
    const deserialized = TreeFS.fromDeserializedSnapshot({
      rootDir: p('/project'),
      fileSystemData: deserialize(serialize(tfs.getSerializableSnapshot())),
      processFile: () => {
        throw new Error('Not implemented');
      },
    });
    expect(deserialized.exists(p('/project/foo/another.js'))).toBe(true);
  });

  test('getSerializableSnapshot returns a copy, getSerializableState does not', () => {
    const snapshot = tfs.getSerializableSnapshot();
    const state = tfs.getSerializableState();
    expect(snapshot).toEqual(state);
    tfs.addOrModify(p('/project/foo/new.js'), [0, 1, 0, null, 0, null]);
    expect(snapshot).not.toEqual(tfs.getSerializableSnapshot());
    expect(state).toEqual(tfs.getSerializableSnapshot());
  });

  test('implements linkStats()', () => {
    expect(tfs.linkStats(p('/project/link-to-foo/another.js'))).toEqual({
      fileType: 'f',
      modifiedTime: 123,
      size: 2,
    });
    expect(tfs.linkStats(p('bar.js'))).toEqual({
      fileType: 'f',
      modifiedTime: 234,
      size: 3,
    });
    expect(tfs.linkStats(p('./link-to-foo'))).toEqual({
      fileType: 'l',
      modifiedTime: 456,
      size: 0,
    });
  });

  describe('lookup', () => {
    test.each([
      [
        p('/project/foo/link-to-another.js'),
        p('/project/foo/another.js'),
        [p('/project/foo/link-to-another.js')],
      ],
      [
        p('/project/foo/link-to-bar.js'),
        p('/project/bar.js'),
        [p('/project/foo/link-to-bar.js')],
      ],
      [
        p('link-to-foo/link-to-another.js'),
        p('/project/foo/another.js'),
        [p('/project/link-to-foo'), p('/project/foo/link-to-another.js')],
      ],
      [
        p('/project/root/outside/external.js'),
        p('/outside/external.js'),
        [p('/project/root')],
      ],
      [p('/outside/../project/bar.js'), p('/project/bar.js'), []],
      [p('root/project/bar.js'), p('/project/bar.js'), [p('/project/root')]],
    ])(
      '%s -> %s through expected symlinks',
      (givenPath, expectedRealPath, expectedSymlinks) => {
        const observations = emptyObservations();
        expect(tfs.lookup(givenPath, observations)).toEqual({
          exists: true,
          canonicalPath: canonical(expectedRealPath),
          realPath: expectedRealPath,
          type: 'f',
          metadata: expect.any(Array),
        });
        expect(observations).toEqual({
          content: new Set(expectedSymlinks.map(canonical)),
          existence: new Set([canonical(expectedRealPath)]),
        });
      },
    );

    test.each([
      [p('/project/bar.js/bad-parent'), [], p('/project/bar.js'), 'bad-parent'],
      [p('/project/bar.js/'), [], p('/project/bar.js'), ''],
      [
        p('/project/link-to-nowhere'),
        [p('/project/link-to-nowhere')],
        p('/project/nowhere'),
        '',
      ],
      [p('/project/not/exists'), [], p('/project/not'), 'exists'],
      [p('/project/root/missing'), [p('/project/root')], p('/missing'), ''],
      [p('/project/../missing'), [], p('/missing'), ''],
      [p('/project/foo/../../missing'), [], p('/missing'), ''],
      [p('/project/foo/../../project/missing'), [], p('/project/missing'), ''],
    ])(
      'non-existence for bad paths, missing files or broken links %s',
      (givenPath, expectedSymlinks, missingPath, remainingPath) => {
        const observations = emptyObservations();
        expect(tfs.lookup(givenPath, observations)).toEqual({
          exists: false,
          canonicalMissingPath: canonical(missingPath),
          remainingPath,
        });
        expect(observations).toEqual({
          content: new Set(expectedSymlinks.map(canonical)),
          existence: new Set([canonical(missingPath)]),
        });
      },
    );

    test.each([
      [p('/project/foo'), p('/project/foo'), []],
      [p('/project/foo/'), p('/project/foo'), []],
      [p('/project/root/outside'), p('/outside'), [p('/project/root')]],
      [p('/project/foo/.'), p('/project/foo'), []],
      [p('/project/foo/..'), p('/project'), []],
    ])(
      'returns type: d for %s',
      (givenPath, expectedRealPath, expectedSymlinks) => {
        const observations = emptyObservations();
        expect(tfs.lookup(givenPath, observations)).toEqual({
          exists: true,
          type: 'd',
          canonicalPath: canonical(expectedRealPath),
          realPath: expectedRealPath,
        });
        expect(observations).toEqual({
          content: new Set(expectedSymlinks.map(canonical)),
          existence: new Set([canonical(expectedRealPath)]),
        });
      },
    );

    test('symlink into itself is missing, rather than following it forever', () => {
      const tfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('a'), [123, 0, 0, null, 'a/b', null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(tfs.lookup(p('/project/a/file.js'))).toMatchObject({
        exists: false,
      });
    });

    describe('unmapped paths', () => {
      // A symlink out of the project.
      const makeTfs = (roots: ?ReadonlyArray<string>) => {
        const tfs = new TreeFS({
          rootDir: p('/project'),
          files: new Map<CanonicalPath, FileMetadata>([
            [
              p('node_modules/store-link'),
              [123, 0, 0, null, '../store/pkg', null],
            ],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        if (roots != null) {
          tfs.setRoots(roots);
        }
        return tfs;
      };
      const recordWithUnmapped = () => ({
        ...emptyObservations(),
        unmapped: new Set<CanonicalPath>(),
      });

      test.each([
        // Outside every root, including through a symlink out of a root. The
        // bucket names where the lookup was headed, beneath where it went
        // missing.
        [
          p('/project/node_modules/store-link/index.js'),
          [],
          p('/store'),
          [p('/store/pkg/index.js')],
        ],
        [p('/shared2/pkg/'), [], p('/shared2'), [p('/shared2/pkg')]],
        // Within a root that has no files, as for a root whose directory does
        // not exist yet: lookups go missing above it, but absence within it is
        // known.
        [
          p('/project/node_modules/store-link/index.js'),
          [p('/store/pkg')],
          p('/store'),
          [],
        ],
        [
          p('/store/other/index.js'),
          [p('/store/pkg')],
          p('/store'),
          [p('/store/other/index.js')],
        ],
      ])(
        '%s with extra roots %s is missing at %s, unmapped: %s',
        (givenPath, extraRoots, missingPath, unmapped) => {
          const tfs = makeTfs([p('/project'), p('/shared'), ...extraRoots]);
          const observations = recordWithUnmapped();
          expect(tfs.lookup(givenPath, observations)).toMatchObject({
            exists: false,
            canonicalMissingPath: canonical(missingPath),
          });
          expect(observations.unmapped).toEqual(
            new Set(unmapped.map(canonical)),
          );
        },
      );

      test('without roots, nothing is unmapped', () => {
        const tfs = makeTfs(null);
        expect(tfs.isMapped(canonical(p('/node_modules/react')))).toBe(true);
      });

      test('isMapped matches path containment over random roots and paths', () => {
        const {RootPathUtils} = require('../RootPathUtils');
        const path = mockPathModule;
        // A seeded PRNG (Park-Miller), so that a failure reproduces.
        let seed = 7;
        const random = () => {
          seed = (seed * 16807) % 2147483647;
          return (seed - 1) / 2147483646;
        };
        const randomPath = () => {
          let result = platform === 'win32' && random() < 0.2 ? 'D:\\' : p('/');
          for (let depth = Math.floor(random() * 5); depth > 0; depth--) {
            // Including names that start with another name, or with '..'.
            const names = ['a', 'ab', 'x', '..a'];
            result = path.join(result, names[Math.floor(random() * 4)]);
          }
          return result;
        };
        const isWithin = (absolutePath: string, root: string) => {
          const relativePath = path.relative(root, absolutePath);
          return (
            relativePath === '' ||
            (relativePath !== '..' &&
              !relativePath.startsWith('..' + path.sep) &&
              !path.isAbsolute(relativePath))
          );
        };
        for (let i = 0; i < 300; i++) {
          const rootDir = randomPath();
          const roots = Array.from(
            {length: 1 + Math.floor(random() * 3)},
            randomPath,
          );
          const tfs = new TreeFS({
            rootDir,
            files: new Map(),
            processFile: () => {
              throw new Error('Not implemented');
            },
          });
          tfs.setRoots(roots);
          const pathUtils = new RootPathUtils(rootDir);
          for (let j = 0; j < 20; j++) {
            const absolutePath = randomPath();
            expect({
              absolutePath,
              mapped: tfs.isMapped(pathUtils.absoluteToNormal(absolutePath)),
              rootDir,
              roots,
            }).toEqual({
              absolutePath,
              mapped: roots.some(root => isWithin(absolutePath, root)),
              rootDir,
              roots,
            });
          }
        }
      });

      test('hierarchicalLookup records unmapped candidates, up to the filesystem root', () => {
        // No file outside the package, so no ancestor of it has a node.
        const tfs = new TreeFS({
          rootDir: p('/ws/app/pkg'),
          files: new Map<CanonicalPath, FileMetadata>([
            [p('src/index.js'), [123, 0, 0, null, 0, null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        tfs.setRoots([p('/ws/app/pkg/src')]);
        const toCanonical = canonicalTo(p('/ws/app/pkg'));
        const observations = recordWithUnmapped();
        expect(
          tfs.hierarchicalLookup(
            p('/ws/app/pkg/lib/index.js'),
            'package.json',
            {breakOnSegment: 'node_modules', subpathType: 'f'},
            observations,
          ),
        ).toBe(null);
        expect(observations.existence).toEqual(
          new Set(
            [
              p('/ws/app/pkg/lib'),
              p('/ws/app/pkg/package.json'),
              p('/ws/app/package.json'),
              p('/ws/package.json'),
              p('/package.json'),
            ].map(toCanonical),
          ),
        );
        expect(observations.unmapped).toEqual(
          new Set(
            [
              p('/ws/app/pkg/lib/index.js'),
              p('/ws/app/pkg/lib/package.json'),
              p('/ws/app/pkg/package.json'),
              p('/ws/app/package.json'),
              p('/ws/package.json'),
              p('/package.json'),
            ].map(toCanonical),
          ),
        );
      });

      // Files are absolute paths, or a symlink and its target.
      test.each([
        // From a missing start path, below where it went missing, until a
        // mapped root with no files.
        [
          p('/ws'),
          [p('/ws/a/node_modules/pkg/index.js')],
          [p('/ws/a/node_modules'), p('/ws/a/b/c/d')],
          p('/ws/a/b/c/d/index.js'),
          p('node_modules/pkg'),
          [p('/ws/a/b/c/node_modules/pkg'), p('/ws/a/b/node_modules/pkg')],
        ],
        // ...and until breakOnSegment.
        [
          p('/ws'),
          [p('/ws/a/node_modules/pkg/index.js')],
          [p('/ws/a/node_modules'), p('/ws/a/b/c/d')],
          p('/ws/a/b/node_modules/x/index.js'),
          p('node_modules/pkg'),
          [
            p('/ws/a/b/node_modules/x/index.js'),
            p('/ws/a/b/node_modules/x/node_modules/pkg'),
          ],
        ],
        // Outside the project.
        [
          p('/ws/app'),
          [p('/ws/a/node_modules/pkg/index.js')],
          [p('/ws/app'), p('/other/lib'), p('/node_modules')],
          p('/other/lib/index.js'),
          p('node_modules/pkg'),
          [p('/other/node_modules/pkg')],
        ],
        // Through a symlink, only from its target onwards.
        [
          p('/ws/app'),
          [
            p('/ws/app/src/index.js'),
            [p('/ws/app/node_modules/@ws/lib'), p('/ws/packages/lib')],
          ],
          [p('/ws/app')],
          p('/ws/app/node_modules/@ws/lib/src/index.js'),
          'package.json',
          [
            p('/ws/packages/lib/src/index.js'),
            p('/ws/packages/lib/src/package.json'),
            p('/ws/packages/lib/package.json'),
          ],
        ],
        ...(platform === 'win32'
          ? [
              // Up to the root of a UNC share.
              [
                '\\\\srv\\share\\proj',
                ['\\\\srv\\share\\proj\\index.js'],
                ['\\\\srv\\share\\proj'],
                '\\\\srv\\share\\proj\\index.js',
                'package.json',
                ['\\\\srv\\share\\package.json'],
              ],
              // Up to a drive's root, whose '..' holds the other drives.
              [
                'C:\\proj',
                ['C:\\proj\\index.js', 'D:\\lib\\index.js'],
                ['C:\\proj', 'D:\\lib'],
                'C:\\proj\\index.js',
                'package.json',
                ['C:\\package.json'],
              ],
              [
                'C:\\proj',
                ['C:\\proj\\index.js', 'D:\\lib\\index.js'],
                ['C:\\proj', 'D:\\lib'],
                'D:\\lib\\index.js',
                'package.json',
                ['D:\\package.json'],
              ],
              [
                'C:\\w\\proj',
                ['C:\\w\\proj\\index.js', ['D:\\links\\proj', 'C:\\w\\proj']],
                ['C:\\w\\proj', 'D:\\links'],
                'D:\\links\\proj',
                'package.json',
                ['D:\\package.json', 'C:\\w\\package.json', 'C:\\package.json'],
              ],
            ]
          : []),
      ])(
        'hierarchicalLookup with rootDir %s, files %s and roots %s, from %s for %s, records unmapped %s',
        (
          rootDir: string,
          files: ReadonlyArray<string | [string, string]>,
          roots: ReadonlyArray<string>,
          startPath: string,
          subpath: string,
          unmapped: ReadonlyArray<string>,
        ) => {
          const {RootPathUtils} = require('../RootPathUtils');
          const pathUtils = new RootPathUtils(rootDir);
          const tfs = new TreeFS({
            rootDir,
            files: new Map<CanonicalPath, FileMetadata>(
              files.map((file): [CanonicalPath, FileMetadata] => {
                const [filePath, target] =
                  typeof file === 'string'
                    ? ([file, null] as [string, null])
                    : file;
                const symlink =
                  target == null
                    ? 0
                    : pathUtils
                        .absoluteToNormal(target)
                        .replaceAll(mockPathModule.sep, '/');
                return [
                  pathUtils.absoluteToNormal(filePath),
                  [123, 0, 0, null, symlink, null],
                ];
              }),
            ),
            processFile: () => {
              throw new Error('Not implemented');
            },
          });
          tfs.setRoots(roots);
          const observations = recordWithUnmapped();
          tfs.hierarchicalLookup(
            startPath,
            subpath,
            {
              breakOnSegment: 'node_modules',
              subpathType: subpath === 'package.json' ? 'f' : 'd',
            },
            observations,
          );
          expect(observations.unmapped).toEqual(
            new Set(unmapped.map(file => pathUtils.absoluteToNormal(file))),
          );
        },
      );
    });

    test.each([
      [40, true],
      [41, false],
    ])('a chain of %i symlinks: exists %s', (length, exists) => {
      const links: Array<[CanonicalPath, FileMetadata]> = [];
      for (let i = 0; i < length; i++) {
        const target = i === length - 1 ? 'file.js' : 'link' + (i + 1);
        links.push([p('link' + i), [123, 0, 0, null, target, null]]);
      }
      const tfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('file.js'), [123, 0, 0, null, 0, null]],
          ...links,
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(tfs.lookup(p('/project/link0'))).toMatchObject({exists});
    });

    test('traversing the same symlink multiple times does not imply a cycle', () => {
      expect(
        tfs.lookup(p('/project/foo/owndir/owndir/another.js')),
      ).toMatchObject({
        exists: true,
        realPath: p('/project/foo/another.js'),
        type: 'f',
      });
    });

    test('ancestors of the root are not reported as missing', () => {
      const tfs = new TreeFS({
        rootDir: p('/deep/project/root'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo/index.js'), [123, 0, 0, null, 0, null]],
          [p('link-up'), [123, 0, 0, null, '..', null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      const toCanonical = canonicalTo(p('/deep/project/root'));
      const expectMissing = (givenPath: string, missingPath: string) => {
        const observations = emptyObservations();
        expect(tfs.lookup(givenPath, observations)).toMatchObject({
          exists: false,
          canonicalMissingPath: toCanonical(missingPath),
        });
        expect(observations.existence).toEqual(
          new Set([toCanonical(missingPath)]),
        );
      };
      expectMissing(p('/deep/missing/bar.js'), p('/deep/missing'));
      expectMissing(p('link-up/bar.js'), p('/deep/project/bar.js'));
      expectMissing(p('../../baz.js'), p('/deep/baz.js'));
      expectMissing(
        p('../../project/root/baz.js'),
        p('/deep/project/root/baz.js'),
      );
    });
  });

  describe('symlinks to an ancestor of the project root', () => {
    beforeEach(() => {
      tfs.addOrModify(p('foo/link-up-2'), [0, 0, 0, null, '..', null]);
    });

    test.each([
      [
        p('foo/link-up-2/project/bar.js'),
        p('/project/bar.js'),
        [p('/project/foo/link-up-2')],
      ],
      [
        p('foo/link-up-2/project/foo/link-up-2/project/bar.js'),
        p('/project/bar.js'),
        [p('/project/foo/link-up-2')],
      ],
      [
        p('foo/link-up-2/project/foo/link-up-2/outside/external.js'),
        p('/outside/external.js'),
        [p('/project/foo/link-up-2')],
      ],
    ])(
      'lookup can find files that go back towards the project root (%s)',
      (mixedPath, expectedRealPath, expectedSymlinks) => {
        const observations = emptyObservations();
        expect(tfs.lookup(mixedPath, observations)).toEqual({
          exists: true,
          canonicalPath: canonical(expectedRealPath),
          realPath: expectedRealPath,
          type: 'f',
          metadata: expect.any(Array),
        });
        expect(observations.content).toEqual(
          new Set(expectedSymlinks.map(canonical)),
        );
      },
    );

    // The project root is one level below the filesystem root here, so a
    // symlink to the filesystem root must resolve to '..', not to ''. That
    // includes relative targets with more '..' segments than there are
    // directories above the symlink: '..' at the filesystem root is the
    // filesystem root itself.
    test.each([[p('/')], ['../..'], ['../../../../..']])(
      'a link to the filesystem root (%s) behaves like a link to ..',
      readlinkResult => {
        const {RootPathUtils} = require('../RootPathUtils');
        const stored = new RootPathUtils(p('/project')).resolveSymlinkToNormal(
          p('foo/link-to-fs-root'),
          readlinkResult,
        );
        expect(stored).toEqual('..');
        tfs.addOrModify(p('foo/link-to-fs-root'), [
          0,
          0,
          0,
          null,
          stored,
          null,
        ]);
        expect(
          tfs.lookup(p('foo/link-to-fs-root/project/bar.js')),
        ).toMatchObject({
          exists: true,
          realPath: p('/project/bar.js'),
        });
      },
    );

    test('lookup can find a file in a directory ending in a dot', () => {
      tfs.addOrModify(p('foo./x.js'), [0, 0, 0, null, 0, null]);
      expect(tfs.lookup(p('/project/root/project/foo./x.js'))).toMatchObject({
        exists: true,
        realPath: p('/project/foo./x.js'),
      });
    });

    test('matchFiles follows a link whose target leads into a directory ending in a dot', () => {
      const dotTfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo./sub/x.js'), [0, 0, 0, null, 0, null]],
          [p('root'), [0, 0, 0, null, '..', null]],
          [p('link-to-sub'), [0, 0, 0, null, 'root/project/foo./sub', null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        Array.from(
          dotTfs.matchFiles({
            follow: true,
            recursive: true,
            rootDir: p('/project'),
          }),
        ),
      ).toEqual([
        p('/project/foo./sub/x.js'),
        p('/project/root/project/foo./sub/x.js'),
        p('/project/root/project/link-to-sub/x.js'),
        p('/project/link-to-sub/x.js'),
      ]);
    });

    test('matchFiles follows links up', () => {
      const matches = [
        ...tfs.matchFiles({
          rootDir: p('/project/foo'),
          follow: true,
          recursive: true,
        }),
      ];
      expect(matches).toContain(
        p('/project/foo/link-up-2/project/foo/another.js'),
      );
      // Only follow a symlink cycle once.
      expect(matches).not.toContain(
        p(
          '/project/foo/link-up-2/project/foo/link-up-2/project/foo/another.js',
        ),
      );
    });
  });

  describe('getDifference', () => {
    test('returns changed (inc. new) and removed files in given FileData', () => {
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        [p('new-file'), [789, 0, 0, null, 0, null]],
        [p('link-to-foo'), [456, 0, 0, null, 'foo', null]],
        // Different modified time, expect new mtime in changedFiles
        [p('foo/another.js'), [124, 0, 0, null, 0, null]],
        [p('link-cycle-1'), [123, 0, 0, null, 'link-cycle-2', null]],
        [p('link-cycle-2'), [123, 0, 0, null, 'link-cycle-1', null]],
        // Was a symlink, now a regular file
        [p('link-to-self'), [123, 0, 0, null, 0, null]],
        [p('link-to-nowhere'), [123, 0, 0, null, 'nowhere', null]],
        [p('node_modules/pkg/a.js'), [123, 0, 0, null, 0, 'a']],
        [p('node_modules/pkg/package.json'), [123, 0, 0, null, 0, 'pkg']],
      ]);
      expect(tfs.getDifference(newFiles)).toEqual({
        changedFiles: new Map<CanonicalPath, FileMetadata>([
          [p('new-file'), [789, 0, 0, null, 0, null]],
          [p('foo/another.js'), [124, 0, 0, null, 0, null]],
          [p('link-to-self'), [123, 0, 0, null, 0, null]],
        ]),
        removedFiles: new Set([
          p('foo/owndir'),
          p('foo/link-to-bar.js'),
          p('foo/link-to-another.js'),
          p('../outside/external.js'),
          p('bar.js'),
          p('abs-link-out'),
          p('root'),
        ]),
        filesToStat: new Map(),
      });
    });

    test('with subpath only considers files under that path', () => {
      // Create a FileData that only includes files under 'foo'
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        [p('foo/another.js'), [124, 0, 0, null, 0, null]], // changed mtime
        // foo/link-to-bar.js and others under foo are missing -> should be in removedFiles
      ]);

      // Without subpath, all files not in newFiles would be removed
      // But with subpath='foo', only files under foo are considered
      expect(tfs.getDifference(newFiles, {subpath: p('foo')})).toEqual({
        changedFiles: new Map<CanonicalPath, FileMetadata>([
          [p('foo/another.js'), [124, 0, 0, null, 0, null]],
        ]),
        removedFiles: new Set([
          p('foo/owndir'),
          p('foo/link-to-bar.js'),
          p('foo/link-to-another.js'),
        ]),
        filesToStat: new Map(),
      });
    });

    test('with subpath of a directory containing rootDir considers everything under it', () => {
      const ancestorTfs = new TreeFS({
        rootDir: p('/repo/packages/app'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('kept.js'), [1, 0, 0, null, 0, null]],
          [p('gone.js'), [1, 0, 0, null, 0, null]],
          [p('../lib/kept.js'), [1, 0, 0, null, 0, null]],
          [p('../lib/gone.js'), [1, 0, 0, null, 0, null]],
          [p('../../other/kept.js'), [1, 0, 0, null, 0, null]],
          [p('../../other/gone.js'), [1, 0, 0, null, 0, null]],
          [p('../../../outside/gone.js'), [1, 0, 0, null, 0, null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      const keptIn = (...paths: Array<string>): FileData =>
        new Map(paths.map(file => [p(file), [1, 0, 0, null, 0, null]]));

      expect(
        ancestorTfs.getDifference(
          keptIn('kept.js', '../lib/kept.js', '../../other/kept.js'),
          {subpath: p('../..')},
        ),
      ).toEqual({
        changedFiles: new Map(),
        removedFiles: new Set([
          p('gone.js'),
          p('../lib/gone.js'),
          p('../../other/gone.js'),
        ]),
        filesToStat: new Map(),
      });
      expect(
        ancestorTfs.getDifference(keptIn('kept.js', '../lib/kept.js'), {
          subpath: '..',
        }),
      ).toEqual({
        changedFiles: new Map(),
        removedFiles: new Set([p('gone.js'), p('../lib/gone.js')]),
        filesToStat: new Map(),
      });
    });

    test('with subpath detects new files under that path', () => {
      // Verify that new files are detected and existing files (under the
      // subdirectory) that are not in newFiles appear in removedFiles
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        [p('foo/another.js'), [123, 2, 0, null, 0, 'another']], // unchanged
        [p('foo/new-file.js'), [456, 0, 0, null, 0, null]], // new file
      ]);

      const result = tfs.getDifference(newFiles, {
        subpath: p('foo'),
      });

      // New file should be in changedFiles
      expect(result.changedFiles.has(p('foo/new-file.js'))).toBe(true);

      // Files not in newFiles should be in removedFiles
      expect(result.removedFiles).toEqual(
        new Set([
          p('foo/owndir'),
          p('foo/link-to-bar.js'),
          p('foo/link-to-another.js'),
        ]),
      );

      // Files outside the subdirectory should NOT be affected
      expect(result.removedFiles.has(p('bar.js'))).toBe(false);
      expect(result.removedFiles.has(p('../outside/external.js'))).toBe(false);
    });

    test('with subpath for non-existent directory returns all as new', () => {
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        [p('nonexistent/file.js'), [123, 0, 0, null, 0, null]],
      ]);

      // Directory doesn't exist, so nothing to compare - all files are new
      expect(tfs.getDifference(newFiles, {subpath: p('nonexistent')})).toEqual({
        changedFiles: new Map<CanonicalPath, FileMetadata>([
          [p('nonexistent/file.js'), [123, 0, 0, null, 0, null]],
        ]),
        removedFiles: new Set(),
        filesToStat: new Map(),
      });
    });

    test.each([
      ['regular file', p('bar.js'), p('bar.js/file.js')],
      ['symlink', p('link-to-foo'), p('link-to-foo/file.js')],
    ])(
      'with subpath of a %s replaced by a directory removes it, and returns all as new',
      (_, subpath, filePath) => {
        const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
          [filePath, [123, 0, 0, null, 0, null]],
        ]);

        expect(tfs.getDifference(newFiles, {subpath})).toEqual({
          changedFiles: newFiles,
          removedFiles: new Set([subpath]),
          filesToStat: new Map(),
        });
      },
    );

    test('returns regular files given without an mtime that had one, with that mtime', () => {
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        // Stat'd before, not now
        [p('foo/another.js'), [null, null, 0, null, 0, null]],
        // Stat'd before with an mtime of 0, outside rootDir, not now
        [p('../outside/external.js'), [null, null, 0, null, 0, null]],
        // Stat'd before and now, with the same mtime
        [p('bar.js'), [234, 3, 0, null, 0, null]],
        // A symlink before, not stat'd now
        [p('link-to-self'), [null, null, 0, null, 0, null]],
        // New, not stat'd
        [p('new-file.js'), [null, null, 0, null, 0, null]],
      ]);

      const {changedFiles, filesToStat} = tfs.getDifference(newFiles);

      expect(filesToStat).toEqual(
        new Map([
          [p('foo/another.js'), 123],
          [p('../outside/external.js'), 0],
        ]),
      );
      expect([...changedFiles.keys()].sort()).toEqual(
        [
          p('foo/another.js'),
          p('../outside/external.js'),
          p('link-to-self'),
          p('new-file.js'),
        ].sort(),
      );
    });

    test('with empty subpath only considers files under the root', () => {
      const newFiles: FileData = new Map<CanonicalPath, FileMetadata>([
        [p('foo/another.js'), [123, 2, 0, null, 0, 'another']],
        [p('foo/owndir'), [0, 0, 0, null, 'foo', null]],
        [p('foo/link-to-bar.js'), [0, 0, 0, null, 'bar.js', null]],
        [p('foo/link-to-another.js'), [0, 0, 0, null, 'foo/another.js', null]],
        [p('link-to-foo'), [456, 0, 0, null, 'foo', null]],
        [p('abs-link-out'), [456, 0, 0, null, '../outside', null]],
        [p('root'), [0, 0, 0, null, '..', null]],
        [p('link-to-nowhere'), [123, 0, 0, null, 'nowhere', null]],
        [p('link-to-self'), [123, 0, 0, null, 'link-to-self', null]],
        [p('link-cycle-1'), [123, 0, 0, null, 'link-cycle-2', null]],
        [p('link-cycle-2'), [123, 0, 0, null, 'link-cycle-1', null]],
        [p('node_modules/pkg/a.js'), [123, 0, 0, null, 0, 'a']],
        [p('node_modules/pkg/package.json'), [123, 0, 0, null, 0, 'pkg']],
      ]);

      // Files outside the root (under '..') are not in a crawl of the root
      expect(tfs.getDifference(newFiles, {subpath: ''}).removedFiles).toEqual(
        new Set([p('bar.js')]),
      );

      // Without a subpath, the whole tree is compared
      expect(tfs.getDifference(newFiles).removedFiles).toEqual(
        new Set([p('../outside/external.js'), p('bar.js')]),
      );
    });
  });

  describe('pathsOutsideRoots', () => {
    const build = (rootDir: string, files: ReadonlyArray<string>) =>
      new TreeFS({
        rootDir: p(rootDir),
        files: new Map<CanonicalPath, FileMetadata>(
          files.map(file => [p(file), [123, 0, 0, null, 0]]),
        ),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });

    test.each([
      [['/root/project'], ['../outside/a.js', '../../far/b.js']],
      [
        ['/root/project/src'],
        ['index.js', '../outside/a.js', '../../far/b.js'],
      ],
      [
        ['/root/project/src', '/root/outside'],
        ['index.js', '../../far/b.js'],
      ],
      [
        ['/root/project/src/deep'],
        ['index.js', 'src/a.js', '../outside/a.js', '../../far/b.js'],
      ],
      [['/root'], ['../../far/b.js']],
      [['/root', '/far'], []],
      [['/'], []],
      [['/root/project', '/root/outside/a.js'], ['../../far/b.js']],
      [
        [],
        [
          'index.js',
          'src/a.js',
          'src/deep/b.js',
          '../outside/a.js',
          '../../far/b.js',
        ],
      ],
    ])('with roots %j', (roots, expected) => {
      const fs = build('/root/project', [
        'index.js',
        'src/a.js',
        'src/deep/b.js',
        '../outside/a.js',
        '../../far/b.js',
      ]);
      expect([...fs.pathsOutsideRoots(roots.map(p))].sort()).toEqual(
        expected.map(p).sort(),
      );
    });

    test('includes symlinks and node_modules', () => {
      expect([...tfs.pathsOutsideRoots([p('/project/foo')])].sort()).toEqual(
        [
          '../outside/external.js',
          'abs-link-out',
          'bar.js',
          'link-cycle-1',
          'link-cycle-2',
          'link-to-foo',
          'link-to-nowhere',
          'link-to-self',
          'node_modules/pkg/a.js',
          'node_modules/pkg/package.json',
          'root',
        ]
          .map(p)
          .sort(),
      );
    });
  });

  describe('resolveSymlinks', () => {
    test.each([
      ['/project/foo', '/project/foo'],
      ['/project/link-to-foo', '/project/foo'],
      ['/project/link-to-foo/missing/dir', '/project/foo/missing/dir'],
      ['/project/abs-link-out/lib', '/outside/lib'],
      ['/project/link-to-nowhere/dir', '/project/nowhere/dir'],
      ['/project/root/project/link-to-foo', '/project/foo'],
      ['/project/missing/link-to-foo', '/project/missing/link-to-foo'],
      ['/project/bar.js/dir', '/project/bar.js/dir'],
      ['/project/link-to-self', '/project/link-to-self'],
      ['/elsewhere/dir', '/elsewhere/dir'],
    ])('%s -> %s', (mixedPath, expected) => {
      expect(tfs.resolveSymlinks(p(mixedPath))).toEqual(p(expected));
    });
  });

  test('hierarchicalLookup from a path ending in "." finds its own directory', () => {
    expect(
      tfs.hierarchicalLookup(p('/project/node_modules/pkg/.'), 'package.json', {
        breakOnSegment: 'node_modules',
        subpathType: 'f',
      }),
    ).toEqual({
      absolutePath: p('/project/node_modules/pkg/package.json'),
      canonicalPath: p('node_modules/pkg/package.json'),
      containerRelativePath: '',
    });
  });

  test.each([p('sub/.'), p('sub/..')])(
    'hierarchicalLookup of a subpath ending in an indirection, %s',
    subpath => {
      expect(
        tfs.hierarchicalLookup(p('/project/foo/.bar'), subpath, {
          breakOnSegment: null,
          subpathType: 'd',
        }),
      ).toBeNull();
    },
  );

  test.each([
    // A link to the grandparent of the root, into another directory
    ['/A/B/C/to-A/other/src/x.js', '/A/other/package.json', 'src/x.js'],
    // ...or back down to the parent of the root
    ['/A/B/C/to-A/B/y/z/w.js', '/A/B/package.json', 'y/z/w.js'],
    // A link to the filesystem root
    ['/A/B/C/to-fs-root/A/other/src/x.js', '/A/other/package.json', 'src/x.js'],
    ['/A/B/C/to-fs-root/A/B/y/z/w.js', '/A/B/package.json', 'y/z/w.js'],
    // A link to the root or one of its ancestors, given relative to the real
    // path it resolves to
    ['/A/B/C/to-C/x/w.js', '/A/B/C/package.json', 'x/w.js'],
    ['/A/B/C/to-A/B/C/x/w.js', '/A/B/C/package.json', 'x/w.js'],
    ['/A/B/to-B/x/w.js', '/A/B/package.json', 'x/w.js'],
  ])(
    'hierarchicalLookup through a link above the root from %s finds %s',
    (startPath, expectedPath, expectedRelativeSubpath) => {
      const tfs = new TreeFS({
        rootDir: p('/A/B/C'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('to-C'), [0, 0, 0, null, '', null]],
          [p('to-A'), [0, 0, 0, null, '../..', null]],
          [p('to-fs-root'), [0, 0, 0, null, '../../..', null]],
          [p('../to-B'), [0, 0, 0, null, '..', null]],
          ...[
            'package.json',
            'x/w.js',
            '../package.json',
            '../x/w.js',
            '../../package.json',
            '../../other/package.json',
            '../../other/src/x.js',
            '../y/z/w.js',
          ].map((posixPath): [CanonicalPath, FileMetadata] => [
            p(posixPath),
            [0, 0, 0, null, 0, null],
          ]),
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        tfs.hierarchicalLookup(p(startPath), 'package.json', {
          breakOnSegment: 'n_m',
          subpathType: 'f',
        }),
      ).toEqual({
        absolutePath: p(expectedPath),
        canonicalPath: canonicalTo(p('/A/B/C'))(p(expectedPath)),
        containerRelativePath: p(expectedRelativeSubpath),
      });
    },
  );

  describe('hierarchicalLookup', () => {
    let tfs: TreeFSType;

    beforeEach(() => {
      tfs = new TreeFS({
        rootDir: p('/A/B/C'),
        files: new Map<CanonicalPath, FileMetadata>(
          (
            [
              [
                p('a/1/package.json'),
                [0, 0, 0, null, 'a/1/real-package.json', null],
              ],
              [
                p('a/2/package.json'),
                [0, 0, 0, null, 'a/2/notexist-package.json', null],
              ],
              [p('a/b/c/d/link-to-C'), [0, 0, 0, null, '', null]],
              [p('a/b/c/d/link-to-B'), [0, 0, 0, null, '..', null]],
              [p('a/b/c/d/link-to-A'), [0, 0, 0, null, '../..', null]],
              [p('a/b/c/d/link-to-fs-root'), [0, 0, 0, null, '../../..', null]],
              [p('link-to-B'), [0, 0, 0, null, '..', null]],
              [
                p('a/b/link-to-missing-n_m'),
                [0, 0, 0, null, 'a/b/n_m/pkg', null],
              ],
              [
                p('a/b/link-to-below-missing-n_m'),
                [0, 0, 0, null, 'a/missing/n_m/pkg', null],
              ],
              [
                p('n_m/workspace/link-to-pkg'),
                [0, 0, 0, null, '../workspace-pkg', null],
              ],
              // A package linked into a store, through a link to the store
              // (as by Bun's isolated linker with a global store)
              [
                p('n_m/linked-pkg'),
                [0, 0, 0, null, 'n_m/.store/linked-pkg@1/n_m/linked-pkg', null],
              ],
              [
                p('n_m/.store/linked-pkg@1'),
                [0, 0, 0, null, '../store/linked-pkg@1', null],
              ],
              // Links through link-to-C, link-to-A and link-to-fs-root
              [
                p('link-via-link-to-C'),
                [0, 0, 0, null, 'a/b/c/d/link-to-C/a/b', null],
              ],
              [
                p('link-via-link-to-A-to-a'),
                [0, 0, 0, null, 'a/b/c/d/link-to-A/B/C/a', null],
              ],
              [
                p('link-via-link-to-fs-root'),
                [0, 0, 0, null, 'a/b/c/d/link-to-fs-root/A', null],
              ],
            ] as Array<[CanonicalPath, FileMetadata]>
          ).concat(
            [
              'a/package.json',
              // A directory named package.json should never match
              'a/b/package.json/index.js',
              'a/b/c/package.json',
              'a/b/c/d/foo.js',
              'a/1/real-package.json',
              'a/b/bar.js',
              'a/n_m/pkg/package.json',
              'a/n_m/pkg/foo.js',
              'a/n_m/pkg/subpath/deep/bar.js',
              'a/n_m/pkg/subpath/package.json',
              'a/n_m/pkg/n_m/pkg2/index.js',
              'a/n_m/pkg/n_m/pkg2/package.json',
              '../../package.json',
              '../../../a/b/package.json',
              '../workspace-pkg/package.json',
              '../store/linked-pkg@1/n_m/linked-pkg/package.json',
              '../store/linked-pkg@1/n_m/linked-pkg/dom/global.js',
            ].map(posixPath => [p(posixPath), [0, 0, 0, null, 0, null]]),
          ),
        ),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
    });

    test('finds the closest directory with a single-segment subpath', () => {
      const observations = emptyObservations();
      expect(
        tfs.hierarchicalLookup(
          p('/A/B/C/a/n_m/pkg/subpath/deep'),
          'n_m',
          {breakOnSegment: null, subpathType: 'd'},
          observations,
        ),
      ).toEqual({
        absolutePath: p('/A/B/C/a/n_m/pkg/n_m'),
        canonicalPath: p('a/n_m/pkg/n_m'),
        containerRelativePath: p('subpath/deep'),
      });
      expect(observations).toEqual({
        content: new Set(),
        existence: new Set([
          p('a/n_m/pkg/subpath/deep/n_m'),
          p('a/n_m/pkg/subpath/n_m'),
          p('a/n_m/pkg/n_m'),
        ]),
      });
    });

    test('finds the closest match for a deep subpath', () => {
      const observations = emptyObservations();
      expect(
        tfs.hierarchicalLookup(
          p('/A/B/C/a/b/c'),
          p('n_m/pkg'),
          {breakOnSegment: null, subpathType: 'd'},
          observations,
        ),
      ).toEqual({
        absolutePath: p('/A/B/C/a/n_m/pkg'),
        canonicalPath: p('a/n_m/pkg'),
        containerRelativePath: p('b/c'),
      });
      expect(observations).toEqual({
        content: new Set(),
        existence: new Set([p('a/b/c/n_m'), p('a/b/n_m'), p('a/n_m/pkg')]),
      });
    });

    test('finds a subpath re-entering the root from an ancestor of the root', () => {
      const observations = emptyObservations();
      expect(
        tfs.hierarchicalLookup(
          p('/A/foo'),
          p('B/C/a/package.json'),
          {breakOnSegment: null, subpathType: 'f'},
          observations,
        ),
      ).toEqual({
        absolutePath: p('/A/B/C/a/package.json'),
        canonicalPath: p('a/package.json'),
        containerRelativePath: 'foo',
      });
      expect(observations).toEqual({
        content: new Set(),
        existence: new Set([p('../../foo'), p('a/package.json')]),
      });
    });

    test.each([[emptyObservations()], [null]])(
      'finds a subpath re-entering the root from an ancestor with no node, with observations %s',
      observations => {
        const tfs = new TreeFS({
          rootDir: p('/A/B/C'),
          files: new Map<CanonicalPath, FileMetadata>([
            [p('a/package.json'), [123, 0, 0, null, 0, null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        expect(
          tfs.hierarchicalLookup(
            p('/A/B/C/x'),
            p('B/C/a/package.json'),
            {breakOnSegment: null, subpathType: 'f'},
            observations,
          ),
        ).toEqual({
          absolutePath: p('/A/B/C/a/package.json'),
          canonicalPath: p('a/package.json'),
          containerRelativePath: p('B/C/x'),
        });
      },
    );

    // The fourth column is paths, besides the match itself, whose addition or
    // removal changes the result, the fifth those whose modification does too -
    // the symlinks traversed.
    test.each([
      ['/A/B/C/a', '/A/B/C/a/package.json', '', [], []],
      [
        '/A/B/C/a/b',
        '/A/B/C/a/package.json',
        'b',
        ['/A/B/C/a/b/package.json'],
        [],
      ],
      [
        '/A/B/C/a/package.json',
        '/A/B/C/a/package.json',
        'package.json',
        ['/A/B/C/a/package.json'],
        [],
      ],
      [
        '/A/B/C/a/b/notexists',
        '/A/B/C/a/package.json',
        'b/notexists',
        ['/A/B/C/a/b/notexists', '/A/B/C/a/b/package.json'],
        [],
      ],
      ['/A/B/C/a/b/c', '/A/B/C/a/b/c/package.json', '', [], []],
      [
        '/A/B/C/other',
        '/A/package.json',
        'B/C/other',
        ['/A/B/C/other', '/A/B/C/package.json', '/A/B/package.json'],
        [],
      ],
      [
        '/A/B/C',
        '/A/package.json',
        'B/C',
        ['/A/B/C/package.json', '/A/B/package.json'],
        [],
      ],
      ['/A/B', '/A/package.json', 'B', ['/A/B/package.json'], []],
      [
        '/A/B/foo',
        '/A/package.json',
        'B/foo',
        ['/A/B/foo', '/A/B/package.json'],
        [],
      ],
      ['/A/foo', '/A/package.json', 'foo', ['/A/foo'], []],
      ['/foo', null, null, ['/foo', '/package.json'], []],
      [
        '/A/B/C/a/b/c/d/link-to-C/foo.js',
        '/A/B/C/a/b/c/package.json',
        'd/link-to-C/foo.js',
        ['/A/B/C/a/b/c/d/package.json', '/A/B/C/foo.js', '/A/B/C/package.json'],
        ['/A/B/C/a/b/c/d/link-to-C'],
      ],
      [
        '/A/B/C/a/b/c/d/link-to-B/C/foo.js',
        '/A/B/C/a/b/c/package.json',
        'd/link-to-B/C/foo.js',
        [
          '/A/B/C/a/b/c/d/package.json',
          '/A/B/C/foo.js',
          '/A/B/C/package.json',
          '/A/B/package.json',
        ],
        ['/A/B/C/a/b/c/d/link-to-B'],
      ],
      [
        '/A/B/C/a/b/c/d/link-to-A/B/C/foo.js',
        '/A/package.json',
        'B/C/foo.js',
        ['/A/B/C/foo.js', '/A/B/C/package.json', '/A/B/package.json'],
        ['/A/B/C/a/b/c/d/link-to-A'],
      ],
      // A symlink in the root to an ancestor of the root
      [
        '/A/B/C/link-to-B/foo.js',
        '/A/package.json',
        'B/foo.js',
        ['/A/B/foo.js', '/A/B/package.json'],
        ['/A/B/C/link-to-B'],
      ],
      [
        '/A/B/C/a/1/foo.js',
        '/A/B/C/a/1/real-package.json',
        'foo.js',
        ['/A/B/C/a/1/foo.js'],
        ['/A/B/C/a/1/package.json'],
      ],
      [
        '/A/B/C/a/2/foo.js',
        '/A/B/C/a/package.json',
        '2/foo.js',
        ['/A/B/C/a/2/foo.js', '/A/B/C/a/2/notexist-package.json'],
        ['/A/B/C/a/2/package.json'],
      ],
      [
        '/A/B/C/a/n_m/pkg/notexist.js',
        '/A/B/C/a/n_m/pkg/package.json',
        'notexist.js',
        ['/A/B/C/a/n_m/pkg/notexist.js'],
        [],
      ],
      [
        '/A/B/C/a/n_m/pkg/subpath/notexist.js',
        '/A/B/C/a/n_m/pkg/subpath/package.json',
        'notexist.js',
        ['/A/B/C/a/n_m/pkg/subpath/notexist.js'],
        [],
      ],
      [
        '/A/B/C/a/n_m/pkg/otherpath/notexist.js',
        '/A/B/C/a/n_m/pkg/package.json',
        'otherpath/notexist.js',
        ['/A/B/C/a/n_m/pkg/otherpath'],
        [],
      ],
      // pkg3 does not exist, doesn't look beyond the containing n_m
      ['/A/B/C/a/n_m/pkg3/foo.js', null, null, ['/A/B/C/a/n_m/pkg3'], []],
      // Does not look beyond n_m, if n_m does not exist
      ['/A/B/C/a/b/n_m/pkg/foo', null, null, ['/A/B/C/a/b/n_m'], []],
      // Nor if a segment above n_m does not exist
      ['/A/B/C/a/missing/n_m/pkg/foo', null, null, ['/A/B/C/a/missing'], []],
      // Only a whole segment stops the walk
      [
        '/A/B/C/a/missing/n_mx/pkg/foo',
        '/A/B/C/a/package.json',
        'missing/n_mx/pkg/foo',
        ['/A/B/C/a/missing'],
        [],
      ],
      [
        '/A/B/C/a/missing/xn_m/pkg/foo',
        '/A/B/C/a/package.json',
        'missing/xn_m/pkg/foo',
        ['/A/B/C/a/missing'],
        [],
      ],
      // The start path's own name never stops the walk, whether or not it
      // exists
      [
        '/A/B/C/a/n_m',
        '/A/B/C/a/package.json',
        'n_m',
        ['/A/B/C/a/n_m/package.json'],
        [],
      ],
      [
        '/A/B/C/a/b/n_m',
        '/A/B/C/a/package.json',
        'b/n_m',
        ['/A/B/C/a/b/n_m', '/A/B/C/a/b/package.json'],
        [],
      ],
      // Nor when it's followed by a trailing separator
      [
        '/A/B/C/a/missing/n_m/',
        '/A/B/C/a/package.json',
        'missing/n_m/',
        ['/A/B/C/a/missing'],
        [],
      ],
      // The lookup does not walk the ancestors of a symlink's target, so a
      // missing n_m among them does not stop it
      [
        '/A/B/C/a/b/link-to-missing-n_m/foo',
        '/A/B/C/a/package.json',
        'b/link-to-missing-n_m/foo',
        ['/A/B/C/a/b/n_m', '/A/B/C/a/b/package.json'],
        ['/A/B/C/a/b/link-to-missing-n_m'],
      ],
      [
        '/A/B/C/a/b/link-to-below-missing-n_m/foo',
        '/A/B/C/a/package.json',
        'b/link-to-below-missing-n_m/foo',
        ['/A/B/C/a/missing', '/A/B/C/a/b/package.json'],
        ['/A/B/C/a/b/link-to-below-missing-n_m'],
      ],
      // Through a link to an ancestor of the root, back into the root
      [
        '/A/B/C/a/b/c/d/link-to-A/B/C/a/b/bar.js',
        '/A/B/C/a/package.json',
        'b/bar.js',
        ['/A/B/C/a/b/bar.js', '/A/B/C/a/b/package.json'],
        ['/A/B/C/a/b/c/d/link-to-A'],
      ],
      [
        '/A/B/C/a/b/c/d/link-to-A/B/C/b/n_m/foo',
        null,
        null,
        ['/A/B/C/b'],
        ['/A/B/C/a/b/c/d/link-to-A'],
      ],
      [
        '/A/B/C/n_m/workspace/link-to-pkg/subpath',
        '/A/B/workspace-pkg/package.json',
        'subpath',
        ['/A/B/workspace-pkg/subpath'],
        ['/A/B/C/n_m/workspace/link-to-pkg'],
      ],
      // Through a link passed through on the way to another link's target
      [
        '/A/B/C/n_m/linked-pkg/dom/global',
        '/A/B/store/linked-pkg@1/n_m/linked-pkg/package.json',
        'dom/global',
        [
          '/A/B/store/linked-pkg@1/n_m/linked-pkg/dom/global',
          '/A/B/store/linked-pkg@1/n_m/linked-pkg/dom/package.json',
        ],
        ['/A/B/C/n_m/linked-pkg', '/A/B/C/n_m/.store/linked-pkg@1'],
      ],
      [
        '/A/B/C/link-via-link-to-C/bar.js',
        '/A/package.json',
        'B/C/link-via-link-to-C/bar.js',
        [
          '/A/B/C/a/b/bar.js',
          '/A/B/C/a/b/package.json',
          '/A/B/C/package.json',
          '/A/B/package.json',
        ],
        ['/A/B/C/link-via-link-to-C', '/A/B/C/a/b/c/d/link-to-C'],
      ],
      [
        '/A/B/C/link-via-link-to-A-to-a/b/c/d/foo.js',
        '/A/B/C/a/b/c/package.json',
        'd/foo.js',
        ['/A/B/C/a/b/c/d/foo.js', '/A/B/C/a/b/c/d/package.json'],
        ['/A/B/C/link-via-link-to-A-to-a', '/A/B/C/a/b/c/d/link-to-A'],
      ],
      [
        '/A/B/C/link-via-link-to-fs-root/B/foo/bar.js',
        '/A/package.json',
        'B/foo/bar.js',
        ['/A/B/foo', '/A/B/package.json'],
        ['/A/B/C/link-via-link-to-fs-root', '/A/B/C/a/b/c/d/link-to-fs-root'],
      ],
    ])(
      '%s => %s (relative %s, existence %s, content %s)',
      (
        startPath,
        expectedPath,
        expectedRelativeSubpath,
        expectedExistence,
        expectedContent,
      ) => {
        const pathMap = (normalPosixPath: string) =>
          mockPathModule.resolve(p('/A/B/C'), p(normalPosixPath));
        const toCanonical = (posixPath: string) =>
          canonicalTo(p('/A/B/C'))(pathMap(posixPath));
        const observations = emptyObservations();
        expect(
          tfs.hierarchicalLookup(
            p(startPath),
            'package.json',
            {
              breakOnSegment: 'n_m',
              subpathType: 'f',
            },
            observations,
          ),
        ).toEqual(
          expectedPath == null
            ? null
            : {
                absolutePath: pathMap(expectedPath),
                canonicalPath: toCanonical(expectedPath),
                containerRelativePath: p(expectedRelativeSubpath),
              },
        );
        expect(observations).toEqual({
          content: new Set(expectedContent.map(toCanonical)),
          existence: new Set(
            (expectedPath == null
              ? expectedExistence
              : [...expectedExistence, expectedPath]
            ).map(toCanonical),
          ),
        });
      },
    );
  });

  describe('matchFiles', () => {
    test('non-recursive, skipping deep paths', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(
              // Test starting with `./` since this is mandatory for parity with Webpack.
              /^\.\/.*/,
            ),
            filterComparePosix: true,
            follow: true,
            recursive: false,
            rootDir: p('/project'),
          }),
        ),
      ).toEqual([p('/project/bar.js')]);
    });

    test('inner directory', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/.*/),
            follow: true,
            recursive: true,
            rootDir: p('/project/foo'),
          }),
        ),
      ).toEqual([
        p('/project/foo/another.js'),
        p('/project/foo/owndir/another.js'),
        p('/project/foo/owndir/link-to-bar.js'),
        p('/project/foo/owndir/link-to-another.js'),
        p('/project/foo/link-to-bar.js'),
        p('/project/foo/link-to-another.js'),
      ]);
    });

    test('outside rootDir', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/.*/),
            follow: true,
            recursive: true,
            rootDir: p('/outside'),
          }),
        ),
      ).toEqual([p('/outside/external.js')]);
    });

    test('ancestor of project root includes project root', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(
              // Test starting with `./` since this is mandatory for parity with Webpack.
              /^\.\/.*\/bar\.js/,
            ),
            filterComparePosix: true,
            follow: true,
            recursive: true,
            rootDir: p('/'),
          }),
        ),
      ).toEqual([p('/project/bar.js'), p('/project/root/project/bar.js')]);
    });

    test('ancestor of project root follows symlinks within the project root', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/\/another\.js$/),
            filterComparePosix: true,
            follow: true,
            recursive: true,
            rootDir: p('/'),
          }),
        ),
      ).toEqual([
        p('/project/foo/another.js'),
        p('/project/foo/owndir/another.js'),
        p('/project/link-to-foo/another.js'),
        p('/project/link-to-foo/owndir/another.js'),
        p('/project/root/project/foo/another.js'),
        p('/project/root/project/foo/owndir/another.js'),
        p('/project/root/project/link-to-foo/another.js'),
        p('/project/root/project/link-to-foo/owndir/another.js'),
      ]);
    });

    test('ancestor of project root follows a symlink in a directory ending in a dot', () => {
      const dotTfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo./x.js'), [0, 0, 0, null, 0, null]],
          [p('foo./link'), [0, 0, 0, null, 'foo.', null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        Array.from(
          dotTfs.matchFiles({
            follow: true,
            recursive: true,
            rootDir: p('/'),
          }),
        ),
      ).toEqual([p('/project/foo./x.js'), p('/project/foo./link/x.js')]);
    });

    test.each([
      [
        '/a/b',
        [
          '/a/b/project/foo/x.js',
          '/a/b/project/link-to-foo/x.js',
          '/a/b/sib/y.js',
        ],
      ],
      [
        '/a',
        [
          '/a/b/project/foo/x.js',
          '/a/b/project/link-to-foo/x.js',
          '/a/b/sib/y.js',
          '/a/c/z.js',
        ],
      ],
      [
        '/',
        [
          '/a/b/project/foo/x.js',
          '/a/b/project/link-to-foo/x.js',
          '/a/b/sib/y.js',
          '/a/c/z.js',
        ],
      ],
    ])(
      'ancestor %s of a deeper project root includes each level once',
      (rootDir, expected) => {
        const deepTfs = new TreeFS({
          rootDir: p('/a/b/project'),
          files: new Map<CanonicalPath, FileMetadata>([
            [p('foo/x.js'), [0, 0, 0, null, 0, null]],
            [p('link-to-foo'), [0, 0, 0, null, 'foo', null]],
            [p('../sib/y.js'), [0, 0, 0, null, 0, null]],
            [p('../../c/z.js'), [0, 0, 0, null, 0, null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        expect(
          Array.from(
            deepTfs.matchFiles({
              follow: true,
              recursive: true,
              rootDir: p(rootDir),
            }),
          ),
        ).toEqual(expected.map(p));
      },
    );

    test('follows a symlink to two levels above the project root', () => {
      const deepTfs = new TreeFS({
        rootDir: p('/a/b/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo/x.js'), [0, 0, 0, null, 0, null]],
          [p('up2'), [0, 0, 0, null, '../..', null]],
          [p('../sib/y.js'), [0, 0, 0, null, 0, null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        Array.from(
          deepTfs.matchFiles({
            follow: true,
            recursive: true,
            rootDir: p('/a/b/project'),
          }),
        ),
      ).toEqual([
        p('/a/b/project/foo/x.js'),
        p('/a/b/project/up2/b/project/foo/x.js'),
        p('/a/b/project/up2/b/sib/y.js'),
      ]);
    });

    test.each([['/a/b/project'], ['/a'], ['/']])(
      '%s lists the project root with nothing above it in the map',
      rootDir => {
        const deepTfs = new TreeFS({
          rootDir: p('/a/b/project'),
          files: new Map<CanonicalPath, FileMetadata>([
            [p('foo/x.js'), [0, 0, 0, null, 0, null]],
            [p('up2'), [0, 0, 0, null, '../..', null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        expect(
          Array.from(
            deepTfs.matchFiles({
              follow: true,
              recursive: true,
              rootDir: p(rootDir),
            }),
          ),
        ).toEqual([
          p('/a/b/project/foo/x.js'),
          p('/a/b/project/up2/b/project/foo/x.js'),
        ]);
      },
    );

    test('recursive', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/.*/),
            follow: true,
            recursive: true,
            rootDir: p('/project'),
          }),
        ),
      ).toEqual([
        p('/project/foo/another.js'),
        p('/project/foo/owndir/another.js'),
        p('/project/foo/owndir/link-to-bar.js'),
        p('/project/foo/owndir/link-to-another.js'),
        p('/project/foo/link-to-bar.js'),
        p('/project/foo/link-to-another.js'),
        p('/project/bar.js'),
        p('/project/link-to-foo/another.js'),
        p('/project/link-to-foo/owndir/another.js'),
        p('/project/link-to-foo/owndir/link-to-bar.js'),
        p('/project/link-to-foo/owndir/link-to-another.js'),
        p('/project/link-to-foo/link-to-bar.js'),
        p('/project/link-to-foo/link-to-another.js'),
        p('/project/abs-link-out/external.js'),
        p('/project/root/project/foo/another.js'),
        p('/project/root/project/foo/owndir/another.js'),
        p('/project/root/project/foo/owndir/link-to-bar.js'),
        p('/project/root/project/foo/owndir/link-to-another.js'),
        p('/project/root/project/foo/link-to-bar.js'),
        p('/project/root/project/foo/link-to-another.js'),
        p('/project/root/project/bar.js'),
        p('/project/root/project/link-to-foo/another.js'),
        p('/project/root/project/link-to-foo/owndir/another.js'),
        p('/project/root/project/link-to-foo/owndir/link-to-bar.js'),
        p('/project/root/project/link-to-foo/owndir/link-to-another.js'),
        p('/project/root/project/link-to-foo/link-to-bar.js'),
        p('/project/root/project/link-to-foo/link-to-another.js'),
        p('/project/root/project/abs-link-out/external.js'),
        p('/project/root/project/node_modules/pkg/a.js'),
        p('/project/root/project/node_modules/pkg/package.json'),
        p('/project/root/outside/external.js'),
        p('/project/node_modules/pkg/a.js'),
        p('/project/node_modules/pkg/package.json'),
      ]);
    });

    test('recursive, no follow', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/.*/),
            follow: false,
            recursive: true,
            rootDir: p('/project'),
          }),
        ),
      ).toEqual([
        p('/project/foo/another.js'),
        p('/project/foo/link-to-bar.js'),
        p('/project/foo/link-to-another.js'),
        p('/project/bar.js'),
        p('/project/node_modules/pkg/a.js'),
        p('/project/node_modules/pkg/package.json'),
      ]);
    });

    test('recursive with filter', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/\/another\.js/),
            filterComparePosix: true,
            follow: true,
            recursive: true,
            rootDir: p('/project'),
          }),
        ),
      ).toEqual([
        p('/project/foo/another.js'),
        p('/project/foo/owndir/another.js'),
        p('/project/link-to-foo/another.js'),
        p('/project/link-to-foo/owndir/another.js'),
        p('/project/root/project/foo/another.js'),
        p('/project/root/project/foo/owndir/another.js'),
        p('/project/root/project/link-to-foo/another.js'),
        p('/project/root/project/link-to-foo/owndir/another.js'),
      ]);
    });

    test('outside root, null rootDir returns matches', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/external/),
            follow: false,
            recursive: true,
            rootDir: null,
          }),
        ),
      ).toEqual([p('/outside/external.js')]);
    });

    test('null rootDir follows a symlink outside the root to its ancestor', () => {
      const deepTfs = new TreeFS({
        rootDir: p('/a/b/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo/x.js'), [0, 0, 0, null, 0, null]],
          [p('../sib/to-a'), [0, 0, 0, null, '../..', null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        Array.from(
          deepTfs.matchFiles({
            follow: true,
            recursive: true,
            rootDir: null,
          }),
        ),
      ).toEqual([
        p('/a/b/project/foo/x.js'),
        p('/a/b/sib/to-a/b/project/foo/x.js'),
      ]);
    });

    test("null rootDir doesn't list outside the root through a symlink", () => {
      const deepTfs = new TreeFS({
        rootDir: p('/a/b/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo/x.js'), [0, 0, 0, null, 0, null]],
          [p('link-to-root'), [0, 0, 0, null, '', null]],
          [p('../sib/y.js'), [0, 0, 0, null, 0, null]],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
      expect(
        Array.from(
          deepTfs.matchFiles({
            follow: true,
            recursive: true,
            rootDir: null,
          }),
        ),
      ).toEqual([
        p('/a/b/project/foo/x.js'),
        p('/a/b/project/link-to-root/foo/x.js'),
        p('/a/b/sib/y.js'),
      ]);
    });

    test('outside root, rootDir set to root has no matches', () => {
      expect(
        Array.from(
          tfs.matchFiles({
            filter: new RegExp(/external/),
            follow: false,
            recursive: true,
            rootDir: '',
          }),
        ),
      ).toEqual([]);
    });

    describe('observations', () => {
      function observe(opts: Parameters<TreeFSType['matchFiles']>[0]) {
        const observations = emptyObservations();
        const files = Array.from(tfs.matchFiles(opts, observations));
        return {files, observations};
      }

      // Every symlink listed is resolved, to decide whether it is a file or a
      // directory, so each is recorded with what it resolved to.
      const topLevelSymlinks = [
        p('/project/link-to-foo'),
        p('/project/abs-link-out'),
        p('/project/root'),
        p('/project/link-to-nowhere'),
        p('/project/link-to-self'),
        p('/project/link-cycle-1'),
        p('/project/link-cycle-2'),
      ];
      const topLevelSymlinkTargets = [
        p('/project/foo'),
        p('/outside'),
        p('/'),
        p('/project/nowhere'),
        p('/project/link-to-self'),
        p('/project/link-cycle-2'),
        p('/project/link-cycle-1'),
      ];

      test.each([
        [
          'records the directory enumerated, non-recursively',
          {recursive: false, rootDir: p('/project')},
          [p('/project'), ...topLevelSymlinks],
          topLevelSymlinkTargets,
        ],
        [
          'records each directory enumerated, recursively',
          {follow: false, recursive: true, rootDir: p('/project')},
          [
            p('/project'),
            p('/project/foo'),
            p('/project/foo/owndir'),
            p('/project/foo/link-to-bar.js'),
            p('/project/foo/link-to-another.js'),
            ...topLevelSymlinks,
            p('/project/node_modules'),
            p('/project/node_modules/pkg'),
          ],
          [
            p('/project/foo'),
            p('/project/bar.js'),
            p('/project/foo/another.js'),
            ...topLevelSymlinkTargets,
          ],
        ],
        [
          'records directories outside the project root by canonical path',
          {follow: false, recursive: true, rootDir: p('/')},
          [
            p('/'),
            p('/project'),
            p('/project/foo'),
            p('/project/foo/owndir'),
            p('/project/foo/link-to-bar.js'),
            p('/project/foo/link-to-another.js'),
            ...topLevelSymlinks,
            p('/project/node_modules'),
            p('/project/node_modules/pkg'),
            p('/outside'),
          ],
          [
            p('/project/foo'),
            p('/project/bar.js'),
            p('/project/foo/another.js'),
            ...topLevelSymlinkTargets,
          ],
        ],
        [
          'records a symlink traversed to reach rootDir',
          {follow: true, recursive: false, rootDir: p('/project/link-to-foo')},
          [
            p('/project/link-to-foo'),
            p('/project/foo'),
            p('/project/foo/owndir'),
            p('/project/foo/link-to-bar.js'),
            p('/project/foo/link-to-another.js'),
          ],
          [
            p('/project/foo'),
            p('/project/bar.js'),
            p('/project/foo/another.js'),
          ],
        ],
        [
          'records the first missing segment of a missing rootDir',
          {rootDir: p('/project/missing/deeper')},
          [],
          [p('/project/missing')],
        ],
        [
          'records a rootDir that is a file',
          {rootDir: p('/project/bar.js')},
          [],
          [p('/project/bar.js')],
        ],
      ])('%s', (_name, opts, content, existence) => {
        expect(observe(opts).observations).toEqual({
          content: new Set(content.map(canonical)),
          existence: new Set(existence.map(canonical)),
        });
      });

      test('records a followed symlink target, and directories beneath it, by canonical path', () => {
        tfs = new TreeFS({
          rootDir: p('/project'),
          files: new Map<CanonicalPath, FileMetadata>([
            [p('src/index.js'), [0, 0, 0, null, 0, null]],
            [p('src/link-to-lib'), [0, 0, 0, null, 'lib', null]],
            [p('lib/nested/deep.js'), [0, 0, 0, null, 0, null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        expect(
          observe({follow: true, recursive: true, rootDir: p('/project/src')}),
        ).toEqual({
          files: [
            p('/project/src/index.js'),
            p('/project/src/link-to-lib/nested/deep.js'),
          ],
          observations: {
            content: new Set(
              [
                p('/project/src'),
                p('/project/src/link-to-lib'),
                p('/project/lib'),
                p('/project/lib/nested'),
              ].map(canonical),
            ),
            existence: new Set([p('/project/lib')].map(canonical)),
          },
        });
      });

      test('records only once iterated', () => {
        const observations = emptyObservations();
        tfs.matchFiles({rootDir: p('/project/foo')}, observations);
        expect(observations).toEqual(emptyObservations());
      });
    });
  });

  test('compare absolute', () => {
    expect(
      Array.from(
        tfs.matchFiles({
          filter: new RegExp(/project/),
          filterCompareAbsolute: true,
          follow: false,
          recursive: true,
          rootDir: null,
        }),
      ),
    ).toEqual([
      p('/project/foo/another.js'),
      p('/project/foo/link-to-bar.js'),
      p('/project/foo/link-to-another.js'),
      p('/project/bar.js'),
      p('/project/node_modules/pkg/a.js'),
      p('/project/node_modules/pkg/package.json'),
    ]);
  });

  describe('mutation', () => {
    describe('addOrModify', () => {
      test('accepts non-real and absolute paths', () => {
        tfs.addOrModify(p('link-to-foo/new.js'), [0, 1, 0, null, 0, null]);
        tfs.addOrModify(p('/project/fileatroot.js'), [0, 2, 0, null, 0, null]);
        expect(tfs.getAllFiles().sort()).toEqual([
          p('/outside/external.js'),
          p('/project/bar.js'),
          p('/project/fileatroot.js'),
          p('/project/foo/another.js'),
          p('/project/foo/new.js'),
          p('/project/node_modules/pkg/a.js'),
          p('/project/node_modules/pkg/package.json'),
        ]);
        expect(tfs.getSize(p('/project/link-to-foo/new.js'))).toEqual(1);
        expect(tfs.getSize(p('/project/fileatroot.js'))).toEqual(2);
      });
    });

    test('adds a file through a symlink to the root at its canonical path', () => {
      tfs.addOrModify(p('link-to-root'), [0, 0, 0, null, '', null]);
      const fileAdded = jest.fn();
      tfs.addOrModify(p('link-to-root/new.js'), [1, 1, 0, null, 0, null], {
        directoryAdded: jest.fn(),
        directoryRemoved: jest.fn(),
        fileAdded,
        fileModified: jest.fn(),
        fileRemoved: jest.fn(),
      });
      expect(fileAdded).toHaveBeenCalledWith(p('new.js'), [
        1,
        1,
        0,
        null,
        0,
        null,
      ]);
      expect(tfs.getAllFiles()).toContain(p('/project/new.js'));
      expect(tfs.getAllFiles()).not.toContain(p('/new.js'));
    });

    describe('bulkAddOrModify', () => {
      test('adds new files and modifies existing, new symlinks work', () => {
        tfs.bulkAddOrModify(
          new Map<CanonicalPath, FileMetadata>([
            [
              p('newdir/link-to-link-to-bar.js'),
              [0, 0, 0, null, 'foo/link-to-bar.js', null],
            ],
            [p('foo/baz.js'), [0, 0, 0, null, 0, null]],
            [p('bar.js'), [999, 1, 0, null, 0, null]],
          ]),
        );

        expect(tfs.getAllFiles().sort()).toEqual([
          p('/outside/external.js'),
          p('/project/bar.js'),
          p('/project/foo/another.js'),
          p('/project/foo/baz.js'),
          p('/project/node_modules/pkg/a.js'),
          p('/project/node_modules/pkg/package.json'),
        ]);

        expect(
          tfs.lookup(p('/project/newdir/link-to-link-to-bar.js')).realPath,
        ).toEqual(p('/project/bar.js'));

        expect(tfs.linkStats('bar.js')).toEqual({
          modifiedTime: 999,
          fileType: 'f',
          size: 1,
        });
      });
    });

    describe('remove', () => {
      test.each([
        [p('bar.js')],
        [p('./bar.js')],
        [p('./link-to-foo/.././bar.js')],
        [p('/outside/../project/./bar.js')],
      ])('removes a file: %s', mixedPath => {
        expect(tfs.linkStats(mixedPath)).not.toBeNull();
        tfs.remove(mixedPath);
        expect(tfs.linkStats(mixedPath)).toBeNull();
      });

      test('deletes a symlink, not its target', () => {
        expect(tfs.linkStats(p('foo/link-to-bar.js'))).not.toBeNull();
        expect(tfs.linkStats(p('bar.js'))).not.toBeNull();
        tfs.remove(p('foo/link-to-bar.js'));
        expect(tfs.linkStats(p('foo/link-to-bar.js'))).toBeNull();
        expect(tfs.linkStats(p('bar.js'))).not.toBeNull();
      });

      test('deletes empty ancestor directories', () => {
        // node_modules/pkg contains two files
        tfs.remove(p('node_modules/pkg/a.js'));
        // Still one file left, we expect the directory to remain
        expect(tfs.lookup(p('node_modules/pkg'))).toMatchObject({
          exists: true,
          type: 'd',
        });
        // Delete the remaining file
        tfs.remove(p('node_modules/pkg/package.json'));
        // Expect the directory to be deleted
        expect(tfs.lookup(p('node_modules/pkg')).exists).toBe(false);
        // And its parent, which is now empty
        expect(tfs.lookup(p('node_modules')).exists).toBe(false);
      });

      test('deleting a non-empty directory also removes its empty parent', () => {
        // node_modules/pkg is the only child of node_modules
        expect(tfs.lookup(p('node_modules/pkg')).exists).toBe(true);
        expect(tfs.lookup(p('node_modules')).exists).toBe(true);
        tfs.remove(p('node_modules/pkg'));
        // Expect the directory and its contents to be deleted
        expect(tfs.lookup(p('node_modules/pkg/a.js')).exists).toBe(false);
        expect(tfs.lookup(p('node_modules/pkg/package.json')).exists).toBe(
          false,
        );
        expect(tfs.lookup(p('node_modules/pkg')).exists).toBe(false);
        // And its parent, which is now empty
        expect(tfs.lookup(p('node_modules')).exists).toBe(false);
      });

      test('deleting all files leaves an empty map', () => {
        for (const {canonicalPath} of tfs.metadataIterator({
          includeSymlinks: true,
          includeNodeModules: true,
        })) {
          tfs.remove(canonicalPath);
        }
        expect(tfs.lookup(p('node_modules')).exists).toBe(false);
        expect(tfs.lookup(p('foo')).exists).toBe(false);
      });

      test('no-op for a non-existent file', () => {
        expect(() => tfs.remove('notexists.js')).not.toThrow();
      });
    });
  });

  describe('metadataIterator', () => {
    test('iterates over all files with Haste names, skipping node_modules and symlinks', () => {
      expect([
        ...tfs.metadataIterator({
          includeSymlinks: false,
          includeNodeModules: false,
        }),
      ]).toEqual([
        {
          baseName: 'another.js',
          canonicalPath: p('foo/another.js'),
          metadata: [123, 2, 0, null, 0, 'another'],
        },
        {
          baseName: 'external.js',
          canonicalPath: p('../outside/external.js'),
          metadata: [0, 0, 0, null, 0, null],
        },
        {
          baseName: 'bar.js',
          canonicalPath: p('bar.js'),
          metadata: [234, 3, 0, null, 0, 'bar'],
        },
      ]);
    });

    test('iterates over all files with Haste names, including node_modules, skipping symlinks', () => {
      expect([
        ...tfs.metadataIterator({
          includeSymlinks: false,
          includeNodeModules: true,
        }),
      ]).toEqual(
        expect.arrayContaining([
          {
            baseName: 'a.js',
            canonicalPath: p('node_modules/pkg/a.js'),
            metadata: [123, 0, 0, null, 0, 'a'],
          },
        ]),
      );
    });

    test('iterates over all files with Haste names, including node_modules and symlinks', () => {
      expect([
        ...tfs.metadataIterator({
          includeSymlinks: true,
          includeNodeModules: false,
        }),
      ]).toEqual(
        expect.arrayContaining([
          {
            baseName: 'link-to-bar.js',
            canonicalPath: p('foo/link-to-bar.js'),
            metadata: [0, 0, 0, null, 'bar.js', null],
          },
        ]),
      );
    });
  });

  describe('getOrComputeSha1', () => {
    const mockProcessFile = jest.fn();

    beforeEach(() => {
      tfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('foo.js'), [123, 0, 0, 'def456', 0, null]],
          [p('bar.js'), [123, 0, 0, null, 0, null]],
          [p('link-to-bar'), [456, 0, 0, null, 'bar.js', null]],
        ]),
        processFile: mockProcessFile,
      });
      mockProcessFile.mockImplementation((filePath, metadata) => {
        metadata[H.SHA1] = 'abc123';
        return;
      });
      mockProcessFile.mockClear();
    });

    test('returns the precomputed SHA-1 of a file if set', async () => {
      expect(await tfs.getOrComputeSha1(p('foo.js'))).toEqual({sha1: 'def456'});
      expect(mockProcessFile).not.toHaveBeenCalled();
    });

    test('calls processFile exactly once if SHA-1 not initially set', async () => {
      expect(await tfs.getOrComputeSha1(p('bar.js'))).toEqual({sha1: 'abc123'});
      expect(mockProcessFile).toHaveBeenCalledWith(
        p('bar.js'),
        expect.any(Array),
        {computeSha1: true},
      );
      mockProcessFile.mockClear();
      expect(await tfs.getOrComputeSha1(p('bar.js'))).toEqual({sha1: 'abc123'});
      expect(mockProcessFile).not.toHaveBeenCalled();
    });

    test('returns file contents alongside SHA-1 if processFile provides it', async () => {
      mockProcessFile.mockImplementationOnce((filePath, metadata) => {
        metadata[H.SHA1] = 'bcd234';
        return Buffer.from('content');
      });
      expect(await tfs.getOrComputeSha1(p('bar.js'))).toEqual({
        sha1: 'bcd234',
        content: Buffer.from('content'),
      });
      expect(mockProcessFile).toHaveBeenCalledWith(
        p('bar.js'),
        expect.any(Array),
        {computeSha1: true},
      );
      mockProcessFile.mockClear();
      expect(await tfs.getOrComputeSha1(p('bar.js'))).toEqual({
        sha1: 'bcd234',
        content: undefined,
      });
      expect(mockProcessFile).not.toHaveBeenCalled();
    });

    test('calls processFile on resolved symlink targets', async () => {
      expect(await tfs.getOrComputeSha1(p('link-to-bar'))).toEqual({
        sha1: 'abc123',
      });
      expect(mockProcessFile).toHaveBeenCalledWith(
        p('bar.js'),
        expect.any(Array),
        {computeSha1: true},
      );
    });

    test('clears stored SHA-1 on modification', async () => {
      let resolve: (sha1: string) => void;
      const processPromise = new Promise(r => (resolve = r));
      mockProcessFile.mockImplementationOnce(async (filePath, metadata) => {
        metadata[H.SHA1] = await processPromise;
      });
      const getOrComputePromise = tfs.getOrComputeSha1(p('bar.js'));
      expect(mockProcessFile).toHaveBeenCalledWith(
        p('bar.js'),
        expect.any(Array),
        {computeSha1: true},
      );
      // Simulate the file being modified while we're waiting for the SHA1.
      tfs.addOrModify(p('bar.js'), [123, 0, 0, null, 0, null]);
      resolve?.('newsha1');
      expect(await getOrComputePromise).toEqual({sha1: 'newsha1'});
      // A second call re-computes
      expect(await tfs.getOrComputeSha1(p('bar.js'))).toEqual({sha1: 'abc123'});
      expect(mockProcessFile).toHaveBeenCalledTimes(2);
    });
  });

  describe('change listener', () => {
    let simpleTfs: TreeFSType;
    const logChange = jest.fn();
    const listener: FileSystemListener = {
      fileAdded: (...args) => logChange('fileAdded', ...args),
      fileModified: (...args) => logChange('fileModified', ...args),
      fileRemoved: (...args) => logChange('fileRemoved', ...args),
      directoryAdded: (...args) => logChange('directoryAdded', ...args),
      directoryRemoved: (...args) => logChange('directoryRemoved', ...args),
    };

    beforeEach(() => {
      logChange.mockClear();
      simpleTfs = new TreeFS({
        rootDir: p('/project'),
        files: new Map<CanonicalPath, FileMetadata>([
          [p('existing.js'), [123, 0, 0, '', 0]],
          [p('dir/nested.js'), [456, 0, 0, '', 0]],
          [p('mylink'), [0, 0, 0, '', 'dir']],
        ]),
        processFile: () => {
          throw new Error('Not implemented');
        },
      });
    });

    describe('addOrModify with listener', () => {
      test('tracks added files when adding a new file', () => {
        simpleTfs.addOrModify(p('new.js'), [789, 0, 0, '', 0], listener);

        expect(logChange.mock.calls).toEqual([
          ['fileAdded', p('new.js'), [789, 0, 0, '', 0]],
        ]);
      });

      test('tracks modified files when modifying an existing file', () => {
        simpleTfs.addOrModify(p('existing.js'), [999, 0, 0, '', 0], listener);

        expect(logChange.mock.calls).toEqual([
          [
            'fileModified',
            p('existing.js'),
            [123, 0, 0, '', 0],
            [999, 0, 0, '', 0],
          ],
        ]);
      });

      test('tracks new directories when adding a file in a new directory', () => {
        simpleTfs.addOrModify(
          p('newdir/file.js'),
          [123, 0, 0, '', '', 0, null],
          listener,
        );

        expect(logChange.mock.calls).toEqual([
          ['directoryAdded', p('newdir')],
          ['fileAdded', p('newdir/file.js'), [123, 0, 0, '', '', 0, null]],
        ]);
      });

      test('tracks multiple new directories for deeply nested paths', () => {
        simpleTfs.addOrModify(
          p('a/b/c/file.js'),
          [123, 0, 0, '', '', 0, null],
          listener,
        );
        expect(logChange.mock.calls).toEqual([
          ['directoryAdded', p('a')],
          ['directoryAdded', p('a/b')],
          ['directoryAdded', p('a/b/c')],
          ['fileAdded', p('a/b/c/file.js'), [123, 0, 0, '', '', 0, null]],
        ]);
      });

      test('does not track existing directories as new', () => {
        simpleTfs.addOrModify(
          p('dir/another.js'),
          [789, 0, 0, '', '', 0, null],
          listener,
        );

        expect(logChange.mock.calls).toEqual([
          ['fileAdded', p('dir/another.js'), [789, 0, 0, '', '', 0, null]],
        ]);
      });
    });

    describe('bulkAddOrModify with listener', () => {
      test('tracks multiple added files', () => {
        simpleTfs.bulkAddOrModify(
          new Map<CanonicalPath, FileMetadata>([
            [p('file1.js'), [1, 0, 0, '', '', 0, null]],
            [p('file2.js'), [2, 0, 0, '', '', 0, null]],
            [p('file3.js'), [3, 0, 0, '', '', 0, null]],
          ]),
          listener,
        );

        expect(logChange.mock.calls).toEqual([
          ['fileAdded', p('file1.js'), [1, 0, 0, '', '', 0, null]],
          ['fileAdded', p('file2.js'), [2, 0, 0, '', '', 0, null]],
          ['fileAdded', p('file3.js'), [3, 0, 0, '', '', 0, null]],
        ]);
      });
    });

    test('accumulates changes across multiple operations', () => {
      simpleTfs.addOrModify(p('new1.js'), [1, 0, 0, '', 0], listener);
      simpleTfs.addOrModify(p('new2/file.js'), [2, 0, 0, '', 0], listener);
      simpleTfs.addOrModify(p('new2/file.js'), [3, 0, 0, '', 0], listener);
      simpleTfs.addOrModify(
        p('new3/nested/file.js'),
        [3, 0, 0, '', 0],
        listener,
      );
      simpleTfs.remove(p('existing.js'), listener);
      simpleTfs.remove(p('new2/file.js'), listener);

      expect(logChange.mock.calls).toEqual([
        ['fileAdded', p('new1.js'), [1, 0, 0, '', 0]],
        ['directoryAdded', p('new2')],
        ['fileAdded', p('new2/file.js'), [2, 0, 0, '', 0]],
        ['fileModified', p('new2/file.js'), [2, 0, 0, '', 0], [3, 0, 0, '', 0]],
        ['directoryAdded', p('new3')],
        ['directoryAdded', p('new3/nested')],
        ['fileAdded', p('new3/nested/file.js'), [3, 0, 0, '', 0]],
        ['fileRemoved', p('existing.js'), [123, 0, 0, '', 0]],
        ['fileRemoved', p('new2/file.js'), [3, 0, 0, '', 0]],
        ['directoryRemoved', p('new2')],
      ]);
    });

    describe('remove with listener', () => {
      test('tracks removed files and directories when deleting a non-empty directory', () => {
        simpleTfs.remove(p('dir'), listener);

        expect(logChange.mock.calls).toEqual([
          ['fileRemoved', p('dir/nested.js'), [456, 0, 0, '', 0]],
          ['directoryRemoved', p('dir')],
        ]);
      });
    });

    describe('symlinks with listener', () => {
      test('tracks added files when adding a symlink', () => {
        simpleTfs.addOrModify(
          p('link-to-existing'),
          [0, 0, 0, '', 'existing.js'],
          listener,
        );

        expect(logChange.mock.calls).toEqual([
          ['fileAdded', p('link-to-existing'), [0, 0, 0, '', 'existing.js']],
        ]);
      });

      test('tracks removed symlinks with their metadata', () => {
        simpleTfs.remove(p('mylink'), listener);
        expect(logChange.mock.calls).toEqual([
          ['fileRemoved', p('mylink'), [0, 0, 0, '', 'dir']],
        ]);
      });
    });
  });

  if (platform === 'win32') {
    describe('cross-drive paths (Windows)', () => {
      let tfsCD: TreeFSType;
      const externalMeta: FileMetadata = [123, 4, 0, null, 0, 'external'];

      beforeEach(() => {
        tfsCD = new TreeFS({
          rootDir: 'C:\\project',
          files: new Map<CanonicalPath, FileMetadata>([
            ['bar.js', [234, 3, 0, null, 0, 'bar']],
            ['..\\..\\D:\\external\\file.js', externalMeta],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
      });

      test('exists() finds a seeded cross-drive file', () => {
        expect(tfsCD.exists('D:\\external\\file.js')).toBe(true);
      });

      test('lookup() returns the absolute drive-prefixed path as realPath', () => {
        expect(tfsCD.lookup('D:\\external\\file.js')).toMatchObject({
          exists: true,
          type: 'f',
          realPath: 'D:\\external\\file.js',
        });
      });

      test('getAllFiles() enumerates cross-drive and in-tree files side by side', () => {
        expect(tfsCD.getAllFiles().sort()).toEqual([
          'C:\\project\\bar.js',
          'D:\\external\\file.js',
        ]);
      });

      test('addOrModify() accepts a new cross-drive absolute path', () => {
        tfsCD.addOrModify('D:\\added\\later.js', [1, 1, 0, null, 0, 'later']);
        expect(tfsCD.exists('D:\\added\\later.js')).toBe(true);
        expect(tfsCD.lookup('D:\\added\\later.js')).toMatchObject({
          exists: true,
          type: 'f',
          realPath: 'D:\\added\\later.js',
        });
      });

      test('remove() deletes a cross-drive entry and prunes empty ancestor dirs', () => {
        tfsCD.remove('D:\\external\\file.js');
        expect(tfsCD.exists('D:\\external\\file.js')).toBe(false);
        expect(tfsCD.lookup('D:\\external').exists).toBe(false);
        expect(tfsCD.exists('C:\\project\\bar.js')).toBe(true);
      });

      test('lookup() reports missing for non-existent cross-drive path', () => {
        expect(tfsCD.lookup('D:\\external\\missing.js')).toMatchObject({
          exists: false,
        });
        expect(tfsCD.exists('E:\\anywhere.js')).toBe(false);
      });

      test('lookup() follows a symlink whose target is a cross-drive path', () => {
        const tfsLink = new TreeFS({
          rootDir: 'C:\\project',
          files: new Map<CanonicalPath, FileMetadata>([
            ['..\\..\\D:\\external\\file.js', externalMeta],
            ['link', [0, 0, 0, null, '../../D:/external/file.js', null]],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        expect(tfsLink.lookup('C:\\project\\link')).toMatchObject({
          exists: true,
          type: 'f',
          realPath: 'D:\\external\\file.js',
        });
      });

      test('matchFiles() with no rootDir follows a symlink on another drive', () => {
        const tfsLink = new TreeFS({
          rootDir: 'C:\\project',
          files: new Map<CanonicalPath, FileMetadata>([
            ['..\\..\\D:\\external\\file.js', externalMeta],
            [
              '..\\..\\D:\\external\\self',
              [0, 0, 0, null, '../../D:/external', null],
            ],
          ]),
          processFile: () => {
            throw new Error('Not implemented');
          },
        });
        // Only the suffix is checked: paths on another drive are joined
        // lexically to the project root (C:\D:\...).
        expect(
          Array.from(
            tfsLink.matchFiles({follow: true, recursive: true, rootDir: null}),
          ),
        ).toContainEqual(
          expect.stringMatching(/\\D:\\external\\self\\file\.js$/),
        );
      });
    });
  }
});

describe('snapshot portability between operating systems', () => {
  const rootFor = (platform: string) =>
    platform === 'win32' ? 'C:\\project' : '/project';

  function loadTreeFS(platform: string): Class<TreeFSType> {
    jest.resetModules();
    const nodePath = jest.requireActual<{
      posix: PathModule,
      win32: PathModule,
    }>('path');
    mockPathModule = platform === 'win32' ? nodePath.win32 : nodePath.posix;
    return require('../TreeFS').default;
  }

  test.each([
    ['posix', 'win32'],
    ['win32', 'posix'],
  ])('a snapshot built on %s follows symlinks on %s', (from, to) => {
    const TreeFSFrom = loadTreeFS(from);
    const sep = mockPathModule.sep;
    const {RootPathUtils} = require('../RootPathUtils');
    const normalizePathSeparatorsToPosix =
      require('../normalizePathSeparatorsToPosix').default;
    const linkPath = ['node_modules', 'pkg'].join(sep);
    // Stored as FileMap stores a readlink result.
    const storedTarget = normalizePathSeparatorsToPosix(
      new RootPathUtils(rootFor(from)).resolveSymlinkToNormal(
        linkPath,
        ['.pnpm', 'pkg@1', 'node_modules', 'pkg'].join(sep),
      ),
    );
    const snapshot = new TreeFSFrom({
      rootDir: rootFor(from),
      files: new Map<CanonicalPath, FileMetadata>([
        [
          [
            'node_modules',
            '.pnpm',
            'pkg@1',
            'node_modules',
            'pkg',
            'a.js',
          ].join(sep),
          [0, 0, 0, null, 0, null],
        ],
        [linkPath, [0, 0, 0, null, storedTarget, null]],
      ]),
      processFile: () => {
        throw new Error('Not implemented');
      },
    }).getSerializableSnapshot();

    const TreeFSTo = loadTreeFS(to);
    const loaded = TreeFSTo.fromDeserializedSnapshot({
      rootDir: rootFor(to),
      // Snapshots are typed opaquely for the cache; this one came from
      // getSerializableSnapshot, so it is a DirectoryNode.
      // $FlowFixMe[incompatible-type]
      fileSystemData: snapshot,
      processFile: () => {
        throw new Error('Not implemented');
      },
    });
    const toPath = (...segments: Array<string>) =>
      segments.join(mockPathModule.sep);
    expect(loaded.lookup(toPath('node_modules', 'pkg', 'a.js'))).toMatchObject({
      exists: true,
      realPath: toPath(
        rootFor(to),
        'node_modules',
        '.pnpm',
        'pkg@1',
        'node_modules',
        'pkg',
        'a.js',
      ),
    });
  });
});
