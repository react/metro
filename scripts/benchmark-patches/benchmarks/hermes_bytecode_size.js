/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 * @oncall react_native
 */

'use strict';

const run = require('../run');
const {formatPct} = require('../stats');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const METRO_CLI = path.resolve(__dirname, '../../../packages/metro/src/cli.js');

const HELP = `  hermes_bytecode_size --hermesc=PATH [--build-command=CMD]
                       <entry>:<platform>...
    Builds each bundle in prod without minifying, as React Native does for
    Hermes, compiles it with \`hermesc -O\`, and reports the bundle and
    bytecode sizes vs unpatched, and whether every run's bytecode is
    byte-identical to unpatched.

    <entry>:<platform>   Entry point as passed to \`metro build\`, and
                         platform. E.g. index.js:ios
    --hermesc=PATH       The hermesc binary, e.g. the app's
                         node_modules/hermes-compiler/hermesc/linux64-bin/hermesc
    --build-command=CMD  Space-separated command that builds a bundle and
                         accepts \`metro build\` arguments (default: this
                         checkout's \`metro build\`).
`;

const OPTIONS = {
  'build-command': {type: 'string'},
  hermesc: {type: 'string'},
};

function parseTargets(specs, options) {
  const hermesc = options.hermesc;
  if (hermesc == null) {
    throw new Error('Missing --hermesc for hermes_bytecode_size');
  }
  const buildCommand = options['build-command']?.split(' ') ?? [
    process.execPath,
    METRO_CLI,
    'build',
  ];
  return specs.map(spec => {
    const [entry, platform] = spec.split(':');
    if (platform == null) {
      throw new Error(`Missing platform in "${spec}"`);
    }
    return {
      buildCommand,
      entry,
      hermesc,
      name: `${path.basename(entry, path.extname(entry))}-${platform}`,
      platform,
    };
  });
}

function measure(bundle, outDir) {
  const outFile = path.join(outDir, `${bundle.name}.js`);
  const bytecodeFile = path.join(outDir, `${bundle.name}.hbc`);
  const log = fs.openSync(path.join(outDir, `${bundle.name}.log`), 'w');
  try {
    const [command, ...args] = bundle.buildCommand;
    run(
      command,
      [
        ...args,
        '--reset-cache',
        `--platform=${bundle.platform}`,
        '--no-dev',
        '--no-minify',
        '-O',
        outFile,
        bundle.entry,
      ],
      {stdio: ['ignore', log, log]},
    );
    run(bundle.hermesc, ['-O', '-emit-binary', '-out', bytecodeFile, outFile], {
      stdio: ['ignore', log, log],
    });
  } finally {
    fs.closeSync(log);
  }
  const bytecode = fs.readFileSync(bytecodeFile);
  return {
    bundleSize: fs.statSync(outFile).size,
    bytecodeHash: crypto.createHash('sha256').update(bytecode).digest('hex'),
    bytecodeSize: bytecode.length,
  };
}

function describe(result) {
  return `bundle ${result.bundleSize} bytes, bytecode ${result.bytecodeSize} bytes`;
}

function formatTable(bundles, variants, results) {
  const lines = [
    '| Bundle | Variant | Bundle (bytes) | Bundle Δ | Bytecode (bytes) | Bytecode Δ | Same as unpatched |',
    '|---|---|--:|--:|--:|--:|---|',
  ];
  for (const bundle of bundles) {
    const base = results.get(bundle.name).get(variants[0].name);
    const baseLast = base[base.length - 1];
    for (const variant of variants) {
      const samples = results.get(bundle.name).get(variant.name);
      const last = samples[samples.length - 1];
      const isBase = variant === variants[0];
      lines.push(
        [
          '',
          bundle.name,
          variant.name,
          last.bundleSize.toLocaleString('en-US'),
          isBase
            ? ''
            : formatPct((last.bundleSize / baseLast.bundleSize - 1) * 100),
          last.bytecodeSize.toLocaleString('en-US'),
          isBase
            ? ''
            : formatPct((last.bytecodeSize / baseLast.bytecodeSize - 1) * 100),
          samples.every((r, i) => r.bytecodeHash === base[i].bytecodeHash)
            ? 'yes'
            : 'NO',
          '',
        ]
          .join(' | ')
          .trim(),
      );
    }
  }
  lines.push('', "Sizes are the last run's.");
  return lines.join('\n') + '\n';
}

module.exports = {
  HELP,
  OPTIONS,
  describe,
  formatTable,
  measure,
  parseTargets,
};
