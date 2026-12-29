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

// $FlowFixMe[untyped-import] in OSS only
import {ESLint} from 'eslint';
import {
  translateFlowDefToTSDef,
  translateFlowToFlowDef,
} from 'flow-api-translator';
import {parse} from 'flow-parser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nullthrows from 'nullthrows';
import * as prettier from 'prettier';
// $FlowFixMe[untyped-import] in OSS only
import SignedSource from 'signedsource';
// $FlowFixMe[untyped-import] in OSS only
import ts from 'typescript';

const WORKSPACE_ROOT = path.resolve(__dirname, '..');

const TYPES_DIR = 'types';
const SRC_DIR = 'src';

type LintMessage = {
  readonly ruleId: ?string,
  readonly message: string,
  readonly line: number,
  ...
};

type LogFn = (typeof console)['log'];
export interface Logger {
  readonly log: LogFn;
  readonly warn: LogFn;
  readonly error: LogFn;
}

export const AUTO_GENERATED_PATTERNS: ReadonlyArray<string> = ['packages/**'];

// Globs of paths for which we do not generate TypeScript definitions,
// matched during glob traversal. A directory match ignores all contents.
const IGNORED_PATTERNS = [
  '**/__tests__',
  '**/__flowtests__',
  '**/__mocks__',
  '**/__fixtures__',
  '**/node_modules',
  'packages/metro-babel-register',
  'packages/*/build',
  'packages/metro/src/cli.js',
  'packages/**/third-party',
  'packages/metro/src/integration_tests',
];

function isSourceTSDeclaration(filePath: string): boolean {
  const parts = filePath.split(path.sep);
  return filePath.endsWith('.d.ts') && parts[2] === SRC_DIR;
}

function isExistingTSDeclaration(filePath: string): boolean {
  const parts = filePath.split(path.sep);
  return filePath.endsWith('.d.ts') && parts[2] === TYPES_DIR;
}

export async function generateTsDefsForJsGlobs(
  globPattern: string | ReadonlyArray<string>,
  opts?: Readonly<{
    verifyOnly?: boolean,
    logger?: Logger,
    mungeUnderscores?: boolean,
  }>,
) {
  const {verifyOnly = false, logger, mungeUnderscores = false} = opts ?? {};
  const linter = new ESLint({
    fix: true,
    cwd: WORKSPACE_ROOT,
    overrideConfig: {
      rules: {
        // Off when linting the repo, because a declaration exported via
        // `typeof` is reported as unused - but the generator relies on it to
        // drop declarations left unused by translation, and acts only on
        // "is defined but never used".
        '@typescript-eslint/no-unused-vars': 'error',
      },
      parserOptions: {
        // typescript-eslint writes its "version of TypeScript which is not
        // officially supported" warning straight to `console.log`, bypassing
        // `logger`. Metro tracks TypeScript ahead of the range typescript-eslint
        // declares, so this fires on every run. Route it through the caller's
        // logger, and disable it outright for callers that pass none — notably
        // the Jest test, where it is pure noise in the report.
        //
        // Note that passing a function also lifts typescript-eslint's own
        // `process.stdout.isTTY` gate on the message, so a piped or redirected
        // run now reports it where it used to be dropped.
        loggerFn:
          logger != null ? (message: string) => logger.warn(message) : false,
      },
    },
  });

  const prettierConfig = await resolvePrettierConfig();

  const globPatterns = Array.isArray(globPattern) ? globPattern : [globPattern];

  const existingDefs = new Set<string>();
  const sourceDefs = new Set<string>();
  const filesToProcess: Array<[jsFile: string, flowSourceFile: string]> =
    Array.from(
      globPatterns
        .flatMap(pattern =>
          fs
            .globSync(pattern, {
              exclude: dirent =>
                IGNORED_PATTERNS.some(ignorePattern =>
                  path.matchesGlob(
                    path.relative(
                      WORKSPACE_ROOT,
                      path.resolve(dirent.parentPath, dirent.name.toString()),
                    ),
                    ignorePattern,
                  ),
                ),
              cwd: WORKSPACE_ROOT,
              withFileTypes: true as true,
            })
            .filter(dirent => dirent.isFile())
            .map(dirent =>
              path.relative(
                WORKSPACE_ROOT,
                path.resolve(dirent.parentPath, dirent.name.toString()),
              ),
            ),
        )
        .reduce((toProcess, filePath) => {
          if (filePath.endsWith('.flow.js')) {
            // For .flow.js files, record the `.flow.js` as the source for the
            // corresponding `.js` file, which is enforced to be a transparent
            // entry file that only registers Babel and re-exports the module.
            toProcess.set(filePath.replace(/\.flow\.js$/, '.js'), filePath);
          } else if (filePath.endsWith('.js.flow')) {
            // A .js.flow declaration file is the Flow source of truth for the
            // adjacent .js file, which may be untyped (e.g. vendored code).
            toProcess.set(filePath.replace(/\.flow$/, ''), filePath);
          } else if (filePath.endsWith('.js') && !toProcess.has(filePath)) {
            toProcess.set(filePath, filePath);
          } else if (isSourceTSDeclaration(filePath)) {
            sourceDefs.add(path.resolve(WORKSPACE_ROOT, filePath));
          } else if (isExistingTSDeclaration(filePath)) {
            existingDefs.add(path.resolve(WORKSPACE_ROOT, filePath));
          }
          return toProcess;
        }, new Map<string, string>())
        .entries(),
    );

  const errors: Array<Readonly<{sourceFile: string, error: unknown}>> = [];
  const generatedDefs = new Map<string, string>();
  const jsDocFiles: Array<{
    jsFile: string,
    sourceFile: string,
    absoluteTsFile: string,
    source: string,
  }> = [];

  async function writeOutputFile(
    sourceContent: string,
    absoluteTsFile: string,
    sourceFile: string,
  ) {
    // Lint and fix the generated output. `lintText` returns no result at all
    // for a path .eslintignore covers - `**/vendor/**`, for one - in which case
    // the output stands unlinted.
    let [lintResult] = await linter.lintText(sourceContent, {
      filePath: absoluteTsFile,
    });
    let lintedOutput = lintResult?.output ?? sourceContent;

    const withoutUnusedGeneratedDeclarations =
      removeUnusedGeneratedDeclarations(
        lintedOutput,
        lintResult?.messages ?? [],
      );

    if (withoutUnusedGeneratedDeclarations !== lintedOutput) {
      [lintResult] = await linter.lintText(withoutUnusedGeneratedDeclarations, {
        filePath: absoluteTsFile,
      });
      lintedOutput = lintResult?.output ?? withoutUnusedGeneratedDeclarations;
    }

    if (logger && lintResult != null && lintResult.messages.length > 0) {
      logger.warn(sourceFile, lintResult.messages);
    }

    const formattedOutput = await prettier.format(lintedOutput, prettierConfig);

    // Add signedsource (generated) token to the header
    const withToken = formattedOutput
      .replace(
        '\n */\n',
        `\n * ${SignedSource.getSigningToken()}\n *` +
          `\n * This file was translated from Flow by ${path.relative(WORKSPACE_ROOT, __filename).replaceAll(path.sep, '/')}` +
          `\n * Original file: ${sourceFile.replaceAll(path.sep, '/')}` +
          '\n * To regenerate, run:' +
          '\n *   js1 build metro-ts-defs (internal) OR' +
          '\n *   yarn run build-ts-defs (OSS) ' +
          '\n */\n',
      )
      // format -> noformat
      .replace(`\n * ${'@'}format\n`, `\n * ${'@'}noformat\n`);

    // Sign the file
    const finalOutput = SignedSource.signFile(withToken);

    generatedDefs.set(absoluteTsFile, finalOutput);
    existingDefs.delete(absoluteTsFile);

    if (verifyOnly) {
      let existingFile = null;
      try {
        existingFile = await fs.promises.readFile(absoluteTsFile, 'utf-8');
        if (finalOutput !== existingFile) {
          errors.push({
            sourceFile,
            error: new Error('.d.ts file is out of sync'),
          });
        }
      } catch {
        errors.push({sourceFile, error: new Error('.d.ts file missing')});
      }
    } else {
      await fs.promises.mkdir(path.dirname(absoluteTsFile), {
        recursive: true,
      });
      await fs.promises.writeFile(absoluteTsFile, finalOutput);
    }
  }

  await Promise.all(
    filesToProcess.map(async ([jsFile, sourceFile]) => {
      const absoluteTsFile = getTSDeclAbsolutePath(jsFile);
      const sourceTSDeclarationPath = path.resolve(
        WORKSPACE_ROOT,
        jsFile.replace(/\.js$/, '.d.ts'),
      );
      const absoluteSourceFile = path.resolve(WORKSPACE_ROOT, sourceFile);

      // If a source .d.ts file exists, copy it directly.
      if (sourceDefs.has(sourceTSDeclarationPath)) {
        const source = await fs.promises.readFile(
          sourceTSDeclarationPath,
          'utf-8',
        );
        await writeOutputFile(source, absoluteTsFile, sourceFile);
        return;
      }

      const source = await fs.promises.readFile(absoluteSourceFile, 'utf-8');
      if (!source.includes('@flow')) {
        errors.push({
          sourceFile,
          error: new Error('Expected @flow directive'),
        });
        return;
      }
      try {
        if (hasCheckJsDocDirective(source)) {
          jsDocFiles.push({jsFile, sourceFile, absoluteTsFile, source});
          return;
        }
        const flowDef = await translateFlowToFlowDef(
          expandFlowCommentTypes(source),
          {},
          {mungeUnderscores},
        );
        const tsDef = await translateFlowDefToTSDef(flowDef);

        const beforeLint = tsDef
          // Fix up gap left in license header by removal of atflow
          .replace('\n *\n *\n', '\n *\n')
          // TypeScript has no analogue for __proto__: null
          .replace(/__proto__: null[,;]?/g, '');

        await writeOutputFile(beforeLint, absoluteTsFile, sourceFile);
      } catch (error) {
        errors.push({sourceFile, error});
      }
    }),
  );

  if (jsDocFiles.length > 0) {
    jsDocFiles.sort((a, b) => a.jsFile.localeCompare(b.jsFile));
    for (const {absoluteTsFile} of jsDocFiles) {
      existingDefs.delete(absoluteTsFile);
    }
    const {emitted, diagnostics} = emitTypeScriptDefinitionsForJsDocFiles(
      jsDocFiles,
      generatedDefs,
      existingDefs,
    );
    for (const diagnostic of diagnostics) {
      errors.push(diagnostic);
    }
    const filesWithDiagnostics = new Set(diagnostics.map(d => d.sourceFile));
    const hasGlobalDiagnostic = diagnostics.some(
      d => d.sourceFile === 'tsconfig.json',
    );
    if (!hasGlobalDiagnostic) {
      await Promise.all(
        jsDocFiles.map(async ({jsFile, sourceFile, absoluteTsFile, source}) => {
          if (filesWithDiagnostics.has(sourceFile)) {
            return;
          }
          const tsDef = emitted.get(jsFile);
          if (tsDef == null) {
            errors.push({
              sourceFile,
              error: new Error(
                'TypeScript did not emit a .d.ts file for JSDoc source',
              ),
            });
            return;
          }
          try {
            const beforeLint = formatLicenseHeaderForJsDoc(source) + tsDef;
            await writeOutputFile(beforeLint, absoluteTsFile, sourceFile);
          } catch (error) {
            errors.push({sourceFile, error});
          }
        }),
      );
    }
  }

  if (existingDefs.size > 0) {
    const orphanedDefs = Array.from(existingDefs);
    if (verifyOnly) {
      orphanedDefs.forEach(sourceFile => {
        errors.push({
          error: new Error('.d.ts appears to be orphaned'),
          sourceFile,
        });
      });
    } else {
      // Delete .d.ts files under a generated location that were not generated.
      await Promise.all(
        orphanedDefs.map(sourceFile => fs.promises.unlink(sourceFile)),
      );
    }
  }
  if (errors.length > 0) {
    errors.sort((a, b) => a.sourceFile.localeCompare(b.sourceFile));
    throw new AggregateError(
      errors,
      'Errors encountered while generating TypeScript definitions',
    );
  }
}

// Files that run in Node without a Babel transform (e.g. worker entry points)
// carry their types in Flow comment syntax, which the translator doesn't see.
// Rewrite them as regular Flow syntax, per
// https://flow.org/en/docs/types/comments/:
//   `/*: T */` -> `: T`
//   `/*:: code */` and `/*flow-include code */` -> `code`
export function expandFlowCommentTypes(source: string): string {
  const declarationSource = source.replace(/^#![^\r\n]*/, '');
  // Splice from the end so earlier comment ranges stay valid.
  return parse(declarationSource, {flow: 'all'}).comments.reduceRight(
    (code, {type, value, range: [start, end]}) => {
      const marker =
        type === 'Block' ? /^(::|flow-include|:)/.exec(value)?.[1] : null;
      if (marker == null) {
        return code;
      }
      const content = value.slice(marker.length);
      return (
        code.slice(0, start) +
        (marker === ':' ? ':' + content : content) +
        code.slice(end)
      );
    },
    declarationSource,
  );
}

export function hasCheckJsDocDirective(source: string): boolean {
  if (!source.includes('@check-jsdoc')) {
    return false;
  }
  const declarationSource = source.replace(/^#![^\r\n]*/, '');
  const ast = parse(declarationSource, {flow: 'all'});
  // Match Flow's docblock parser: skip leading directive prologues (e.g. 'use strict')
  // and split comment tokens on whitespace / '*' / '/'.
  const firstNonDirectiveStmt = ast.body.find(
    stmt =>
      stmt.type !== 'ExpressionStatement' ||
      stmt.expression.type !== 'Literal' ||
      typeof stmt.expression.value !== 'string',
  );
  const cutoff =
    firstNonDirectiveStmt != null
      ? firstNonDirectiveStmt.range[0]
      : declarationSource.length;
  return ast.comments.some(
    comment =>
      comment.range[0] < cutoff &&
      comment.value.split(/[\s*/]+/).includes('@check-jsdoc'),
  );
}

function formatLicenseHeaderForJsDoc(source: string): string {
  const normalized = source.replace(/\r\n/g, '\n');
  const match = normalized.match(/^(?:#![^\n]*\n)?\s*(\/\*\*[\s\S]*?\*\/)/);
  if (match != null) {
    const candidate = match[1];
    const isJsDocTypeComment =
      /@(?:typedef|type|implements|template|param|returns?)\b/.test(candidate);
    if (!isJsDocTypeComment) {
      const cleaned = candidate
        .replace(/^\s*\*\s*@flow\b[^\n]*\n/gm, '')
        .replace(/^\s*\*\s*@check-jsdoc\b[^\n]*\n/gm, '')
        .replace(/(\n \*)\n \*(?=\n \*\/)/g, '$1');
      if (cleaned.includes('\n */\n') || cleaned.endsWith('\n */')) {
        return cleaned + '\n\n';
      }
    }
  }
  return '/**\n * @format\n */\n\n';
}

function normalizeTsPath(filePath: string): string {
  const normalized = path.resolve(filePath).replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseJsonc(content: string): Readonly<{
  compilerOptions?: Readonly<{
    paths?: Readonly<{[key: string]: ReadonlyArray<string>}>,
    ...
  }>,
  ...
}> {
  // Strip // and /* */ comments outside string literals, plus trailing commas.
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') {
        i++;
      }
      if (i < content.length) {
        out += '\n';
      }
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (
        i < content.length &&
        !(content[i] === '*' && content[i + 1] === '/')
      ) {
        i++;
      }
      i++;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function symlinkDir(target: string, linkPath: string): void {
  fs.symlinkSync(
    target,
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

function copyFilteredDtsDir(
  srcDir: string,
  dstDir: string,
  excludedAbsPaths: ReadonlySet<string>,
): void {
  for (const entry of fs.readdirSync(srcDir, {withFileTypes: true})) {
    const name = entry.name.toString();
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (entry.isDirectory()) {
      copyFilteredDtsDir(srcPath, dstPath, excludedAbsPaths);
    } else if (entry.isFile() && !excludedAbsPaths.has(srcPath)) {
      fs.mkdirSync(dstDir, {recursive: true});
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

// TypeScript directly reads JSDoc `@type`/`@typedef`/`@implements` annotations
// in plain JS files (`allowJs` + `declaration`), whereas `flow-api-translator`
// only translates Flow syntax. Stage generated sibling `.d.ts` files beside the
// JSDoc `.js` sources in a temp directory so relative `import('./...')` types
// resolve to their `.d.ts` declarations rather than Flow `.js` sources, then
// run TypeScript declaration emit once for all `@check-jsdoc` files.
export function emitTypeScriptDefinitionsForJsDocFiles(
  jsDocFiles: ReadonlyArray<{
    jsFile: string,
    sourceFile: string,
    source: string,
    ...
  }>,
  generatedDefs: ReadonlyMap<string, string>,
  orphanedDefs: ReadonlySet<string> = new Set(),
): Readonly<{
  emitted: Map<string, string>,
  diagnostics: Array<Readonly<{sourceFile: string, error: Error}>>,
}> {
  const emitted = new Map<string, string>();
  const diagnostics: Array<Readonly<{sourceFile: string, error: Error}>> = [];
  if (jsDocFiles.length === 0) {
    return {emitted, diagnostics};
  }

  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'metro-jsdoc-dts-')),
  );

  try {
    const stageRoot = path.join(tmpDir, 'stage');
    const outDir = path.join(tmpDir, 'out');
    fs.mkdirSync(stageRoot, {recursive: true});

    // Establish an explicit package.json + node_modules boundary inside
    // stageRoot so ancestor directories (e.g. a stray /tmp/package.json with
    // "type": "module") cannot affect CJS/ESM detection and npm imports resolve.
    const rootPkgJson = path.join(WORKSPACE_ROOT, 'package.json');
    if (fs.existsSync(rootPkgJson)) {
      fs.copyFileSync(rootPkgJson, path.join(stageRoot, 'package.json'));
    }
    const tsPkgDir = path.dirname(
      require.resolve('typescript/package.json', {paths: [WORKSPACE_ROOT]}),
    );
    const workspaceNodeModules = path.dirname(tsPkgDir);
    if (fs.existsSync(workspaceNodeModules)) {
      symlinkDir(workspaceNodeModules, path.join(stageRoot, 'node_modules'));
    }

    // Stage existing on-disk `packages/*/types/**/*.d.ts` (excluding orphaned
    // defs) as fallback for single-file globs, plus each package's package.json
    // and node_modules (for pnpm workspaces), then overlay freshly generated
    // Phase-1 defs so `verifyOnly` and clean builds see up-to-date siblings.
    const packagesDir = path.join(WORKSPACE_ROOT, 'packages');
    if (fs.existsSync(packagesDir)) {
      for (const pkg of fs.readdirSync(packagesDir)) {
        const pkgDir = path.join(packagesDir, pkg);
        const stagePkgDir = path.join(stageRoot, 'packages', pkg);
        const pkgJson = path.join(pkgDir, 'package.json');
        if (fs.existsSync(pkgJson)) {
          fs.mkdirSync(stagePkgDir, {recursive: true});
          fs.copyFileSync(pkgJson, path.join(stagePkgDir, 'package.json'));
        }
        const pkgNodeModules = path.join(pkgDir, 'node_modules');
        if (fs.existsSync(pkgNodeModules)) {
          fs.mkdirSync(stagePkgDir, {recursive: true});
          symlinkDir(pkgNodeModules, path.join(stagePkgDir, 'node_modules'));
        }
        const typesDir = path.join(pkgDir, TYPES_DIR);
        if (fs.existsSync(typesDir)) {
          copyFilteredDtsDir(
            typesDir,
            path.join(stagePkgDir, SRC_DIR),
            orphanedDefs,
          );
        }
      }
    }

    for (const [absoluteTsFile, content] of generatedDefs) {
      const rel = path.relative(WORKSPACE_ROOT, absoluteTsFile);
      const parts = rel.split(path.sep);
      if (parts[0] === 'packages' && parts[2] === TYPES_DIR) {
        parts[2] = SRC_DIR;
        const dst = path.join(stageRoot, parts.join(path.sep));
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.writeFileSync(dst, content);
      }
    }

    const stagedToSource = new Map<string, string>();
    const stagedJsRelPaths = new Set<string>();
    const stagedFiles: Array<string> = [];
    for (const {jsFile, sourceFile, source} of jsDocFiles) {
      const dst = path.join(stageRoot, jsFile);
      fs.mkdirSync(path.dirname(dst), {recursive: true});
      const staleDts = dst.replace(/\.js$/, '.d.ts');
      if (fs.existsSync(staleDts)) {
        fs.unlinkSync(staleDts);
      }
      fs.writeFileSync(dst, source);
      stagedFiles.push(dst);
      stagedToSource.set(normalizeTsPath(dst), sourceFile);
      stagedJsRelPaths.add('./' + jsFile.replaceAll(path.sep, '/'));
    }

    const nodeTypesDir = path.dirname(
      path.dirname(
        require.resolve('@types/node/package.json', {paths: [WORKSPACE_ROOT]}),
      ),
    );

    const tsconfigRaw = parseJsonc(
      fs.readFileSync(path.join(WORKSPACE_ROOT, 'tsconfig.json'), 'utf8'),
    );
    const paths: {[key: string]: Array<string>} = {};
    for (const [key, values] of Object.entries(
      tsconfigRaw.compilerOptions?.paths ?? {},
    )) {
      if (Array.isArray(values)) {
        paths[key] = values.map(v => {
          const rewritten = String(v).replace(
            new RegExp(`^(\\.\\/packages\\/[^/]+\\/)${TYPES_DIR}(?=\\/|$)`),
            `$1${SRC_DIR}`,
          );
          const asJs = rewritten.replace(/\.d\.ts$/, '.js');
          return stagedJsRelPaths.has(asJs) ? asJs : rewritten;
        });
      }
    }

    const {options, errors: optionErrors} = ts.convertCompilerOptionsFromJson(
      {
        allowJs: true,
        checkJs: false,
        declaration: true,
        emitDeclarationOnly: true,
        esModuleInterop: true,
        module: 'node16',
        moduleResolution: 'node16',
        newLine: 'lf',
        noEmit: false,
        noEmitOnError: true,
        outDir,
        paths,
        removeComments: true,
        rootDir: stageRoot,
        skipLibCheck: true,
        strict: true,
        target: 'es2022',
        typeRoots: [nodeTypesDir],
        types: ['node'],
      },
      stageRoot,
    );

    if (optionErrors.length > 0) {
      for (const diag of optionErrors) {
        diagnostics.push({
          sourceFile: 'tsconfig.json',
          error: new Error(
            ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
          ),
        });
      }
      return {emitted, diagnostics};
    }

    const program = ts.createProgram(stagedFiles, options);
    const emitResult = program.emit();

    for (const diag of emitResult.diagnostics) {
      const diagFile = diag.file?.fileName;
      let sourceFile = 'tsconfig.json';
      if (diagFile != null) {
        const mapped = stagedToSource.get(normalizeTsPath(diagFile));
        sourceFile = mapped ?? path.relative(stageRoot, diagFile);
      }
      diagnostics.push({
        sourceFile,
        error: new Error(
          ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
        ),
      });
    }

    for (const {jsFile} of jsDocFiles) {
      const outPath = path.join(outDir, jsFile.replace(/\.js$/, '.d.ts'));
      if (fs.existsSync(outPath)) {
        emitted.set(jsFile, fs.readFileSync(outPath, 'utf8'));
      }
    }
  } finally {
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }

  return {emitted, diagnostics};
}

function removeUnusedGeneratedDeclarations(
  sourceContent: string,
  messages: ReadonlyArray<LintMessage>,
): string {
  const lines = sourceContent.split('\n');

  for (const message of messages) {
    if (message.ruleId !== '@typescript-eslint/no-unused-vars') {
      continue;
    }

    const name = message.message.match(
      /^'([^']+)' is defined but never used/,
    )?.[1];
    if (name == null || message.line == null) {
      continue;
    }

    const lineIndex = message.line - 1;

    if (
      removeSingleBindingImportAtLine(lines, lineIndex, name) ||
      removeDeclareConstAtLine(lines, lineIndex, name)
    ) {
      continue;
    }
  }

  return lines.join('\n');
}

function removeSingleBindingImportAtLine(
  lines: Array<string>,
  lineIndex: number,
  name: string,
): boolean {
  const start = findBlockStart(lines, lineIndex, line =>
    /^\s*import\s/.test(line),
  );
  if (start == null) {
    return false;
  }

  const end = findBlockEnd(lines, start);
  if (end == null) {
    return false;
  }

  const statement = lines.slice(start, end + 1).join('\n');
  if (!isSingleBindingImport(statement, name)) {
    return false;
  }

  lines.splice(start, end - start + 1);
  return true;
}

function removeDeclareConstAtLine(
  lines: Array<string>,
  lineIndex: number,
  name: string,
): boolean {
  const declarationPattern = new RegExp(
    `^\\s*declare const ${escapeRegExp(name)}\\b`,
  );
  const start = findBlockStart(lines, lineIndex, line =>
    declarationPattern.test(line),
  );
  if (start == null) {
    return false;
  }

  const end = findBlockEnd(lines, start);
  if (end == null) {
    return false;
  }

  lines.splice(start, end - start + 1);
  return true;
}

function findBlockStart(
  lines: ReadonlyArray<string>,
  lineIndex: number,
  predicate: (line: string) => boolean,
): ?number {
  for (let i = lineIndex; i >= 0; i--) {
    if (predicate(lines[i])) {
      return i;
    }
  }
  return null;
}

function findBlockEnd(lines: ReadonlyArray<string>, start: number): ?number {
  for (let i = start; i < lines.length; i++) {
    if (/;\s*$/.test(lines[i])) {
      return i;
    }
  }
  return null;
}

function isSingleBindingImport(statement: string, name: string): boolean {
  const escapedName = escapeRegExp(name);
  const compact = statement.replace(/\s+/g, ' ').trim();
  return (
    new RegExp(`^import ${escapedName} from `).test(compact) ||
    new RegExp(`^import \\* as ${escapedName} from `).test(compact) ||
    new RegExp(`^import \\{ ${escapedName} \\} from `).test(compact) ||
    new RegExp(`^import \\{${escapedName}\\} from `).test(compact)
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getTSDeclAbsolutePath(jsRelativePath: string) {
  const parts = jsRelativePath.split(path.sep);
  if (parts[2] !== 'src') {
    throw new Error(
      'Expected relative path of the form packages/<pkg>/src/...',
    );
  }
  parts[2] = TYPES_DIR;
  const basename = nullthrows(parts.pop());
  parts.push(basename.slice(0, -3) + '.d.ts');
  return path.resolve(WORKSPACE_ROOT, parts.join(path.sep));
}

async function resolvePrettierConfig() {
  const fakeTsDecl = path.resolve(__dirname, './dummy.d.ts');
  return {
    ...(await prettier.resolveConfig(fakeTsDecl)),
    filepath: fakeTsDecl,
    printWidth: 200,
  };
}

// When run as a script, execute pattern from argv
if (process.mainModule === module) {
  // Usage: node scripts/generateTypeScriptDefinitions.js [glob...]
  // Omit globs to use hardcoded defaults.
  generateTsDefsForJsGlobs(
    process.argv.length >= 3 ? process.argv.slice(2) : AUTO_GENERATED_PATTERNS,
    {logger: console},
  ).catch(error => {
    process.exitCode = 1;
    console.error(error);
  });
}
