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

const Metro = require('../../..');
const execBundle = require('../execBundle');
const {mergeConfig} = require('metro-config');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.setTimeout(60_000);

const cases = [
  {
    name: 'preserves a binding through a mixed star and renamed diamond',
    files: {
      'index.js': `import {x} from './barrel.js'; export const result = x;`,
      'barrel.js': `export * from './left.js'; export * from './right.js';`,
      'left.js': `export {alias as x} from './alias.js';`,
      'alias.js': `export {x as alias} from './base.js';`,
      'right.js': `export * from './base.js';`,
      'base.js': `export const x = 42;`,
    },
    expected: 42,
  },
  {
    name: 'does not evaluate a later namespace during a cycle',
    files: {
      'index.js': `
        import {early, saved} from './b.js';
        import * as ns from './c.js';
        export function read() { return ns; }
        export const result = [early, ns.x, saved === ns, Object.keys(saved)];
      `,
      'b.js': `
        import {read} from './index.js';
        export let early;
        export const saved = read();
        try { early = saved.x; } catch (e) { early = e.name; }
      `,
      'c.js': `export const x = 42;`,
    },
    differsFromSpec: true,
  },
  {
    name: 'preserves a named import through a shared star diamond',
    files: {
      'index.js': `import {x} from './barrel.js'; export const result = x;`,
      'barrel.js': `export * from './left.js'; export * from './right.js';`,
      'left.js': `export * from './base.js';`,
      'right.js': `export * from './base.js';`,
      'base.js': `export const x = 42;`,
    },
    expected: 42,
  },
  {
    name: 'preserves reserved words alongside ordinary star exports',
    files: {
      'index.js': `
        import {class as answer, x} from './barrel.js';
        export const result = [answer, x];
      `,
      'barrel.js': `export * from './base.js';`,
      'base.js': `const value = 42; export {value as class}; export const x = 1;`,
    },
    expected: [42, 1],
  },
  {
    name: 'reads a namespace during a cycle and preserves its identity',
    files: {
      'index.js': `
        import * as ns from './b.js';
        export function read() { return ns; }
        export const result = [ns.early, ns.saved === ns];
      `,
      'b.js': `
        import {read} from './index.js';
        export const x = 42;
        export const saved = read();
        export const early = saved.x;
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'reads both forms of namespace re-export during a cycle',
    files: {
      'index.js': `
        export * as direct from './b.js';
        import * as ns from './b.js';
        export {ns};
        export const result = ns.early;
      `,
      'b.js': `
        import {direct, ns} from './index.js';
        export const x = 42;
        export const early = [direct.x, ns.x, direct === ns];
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'caches constant default aliases but not aliases of live imports',
    files: {
      'index.js': `
        import {default as helper} from './helper.js';
        import current from './alias.js';
        import {advance} from './state.js';
        const before = current;
        advance();
        export const result = [helper(), before, current];
      `,
      'helper.js': `function helper() { return 42; } export {helper as default};`,
      'alias.js': `import {value} from './state.js'; export {value as default};`,
      'state.js': `export let value = 1; export function advance() { value++; }`,
    },
    differsFromSpec: true,
  },
  {
    name: 'distinguishes a mutable default declaration from a default expression',
    files: {
      'index.js': `
        import read from './mutable.js';
        import snapshot from './snapshot.js';
        import {swap} from './mutable.js';
        const before = read();
        swap();
        export const result = [before, read(), snapshot()];
      `,
      'mutable.js': `
        export default function read() { return 1; }
        export function swap() { read = () => 2; }
      `,
      'snapshot.js': `
        let read = () => 3;
        export default read;
        read = () => 4;
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'preserves evaluation and namespace of a default-only star',
    files: {
      'index.js': `
        import * as ns from './barrel.js';
        export const result = [Object.keys(ns), globalThis.evaluations];
      `,
      'barrel.js': `export * from './values.js';`,
      'values.js': `
        globalThis.evaluations = (globalThis.evaluations || 0) + 1;
        export default 42;
      `,
    },
    expected: [[], 1],
  },
  {
    name: 'keeps ambiguous names local to each star barrel',
    files: {
      'index.js': `
        import * as ambiguous from './ambiguous.js';
        import * as clear from './clear.js';
        export const result = [Object.keys(ambiguous), Object.keys(clear), clear.value];
      `,
      'ambiguous.js': `export * from './one.js'; export * from './two.js';`,
      'clear.js': `export * from './one.js';`,
      'one.js': `export const value = 1;`,
      'two.js': `export const value = 2;`,
    },
    differsFromSpec: true,
  },
  {
    name: 'only assumes imports before a cyclic re-export are initialized',
    files: {
      'index.js': `export {result} from './cycle.js';`,
      'cycle.js': `
        import first from './first.js';
        export {result} from './reader.js';
        import last from './last.js';
        export function read() { return [first(), last()]; }
      `,
      'reader.js': `import {read} from './cycle.js'; export const result = read();`,
      'first.js': `export default function first() { return 1; }`,
      'last.js': `export default function last() { return 2; }`,
    },
    differsFromSpec: true,
  },
  {
    name: 'forwards CommonJS additions alongside an ESM default',
    files: {
      'index.js': `
        import * as ns from './barrel.js';
        export const result = [Object.keys(ns), ns.extra];
      `,
      'barrel.js': `export * from './values.js';`,
      'values.js': `exports.extra = 42; export default 1;`,
    },
    expected: [['extra'], 42],
  },
  {
    name: 'preserves explicit lexical exports over stars in an acyclic namespace',
    files: {
      'index.js': `
        import * as ns from './barrel.js';
        export const result = [Object.keys(ns).sort(), ns.x];
      `,
      'barrel.js': `export * from './values.js'; export const x = 42;`,
      'values.js': `export const x = 1; export const y = 2;`,
    },
    expected: [['x', 'y'], 42],
  },
  {
    name: 'initializes imports on demand when a cycle calls a hoisted export',
    files: {
      'index.js': `export {result} from './a.js';`,
      'a.js': `
        import {result} from './b.js';
        import {value} from './values.js';
        export function read() { return value(); }
        export {result};
      `,
      'b.js': `import {read} from './a.js'; export const result = read();`,
      'values.js': `export function value() { return 42; }`,
    },
    differsFromSpec: true,
  },
  {
    name: 'reads a mutable default through a re-export after minification',
    files: {
      'index.js': `
        import value, {advance} from './barrel.js';
        const before = value;
        advance();
        export const result = [before, value];
      `,
      'barrel.js': `export {default, advance} from './state.js';`,
      'state.js': `
        let value = 1;
        export {value as default};
        export function advance() { value++; }
      `,
    },
    minify: true,
    differsFromSpec: true,
  },
  {
    name: 'evaluates effectful dependencies of a dead exported function',
    files: {
      'index.js': `
        import {live} from './lib.js';
        export const result = [live, globalThis.initialized];
      `,
      'lib.js': `
        import {value} from './init.js';
        export function dead() { return value + 'DEAD_OWNER'; }
        export const live = 42;
      `,
      'init.js': `globalThis.initialized = true; export const value = 1;`,
    },
    removed: ['DEAD_OWNER'],
    expected: [42, true],
  },
  {
    name: 'keeps missing and ambiguous namespace reads undefined',
    files: {
      'index.js': `
        import * as ns from './barrel.js';
        export const result = [ns.missing === undefined, ns.x === undefined];
      `,
      'barrel.js': `export * from './a.js'; export * from './b.js';`,
      'a.js': `export const x = 1;`,
      'b.js': `export const x = 2;`,
    },
    sideEffects: false,
    differsFromSpec: true,
  },
  {
    name: 'omits ambiguous star exports but preserves a shared origin',
    files: {
      'index.js': `
        import * as ns from './barrel.js';
        export const result = [Object.keys(ns).sort(), ns.shared];
      `,
      'barrel.js': `export * from './left.js'; export * from './right.js';`,
      'left.js': `export * from './shared.js'; export const conflict = 1;`,
      'right.js': `export * from './shared.js'; export const conflict = 1;`,
      'shared.js': `export const shared = 42;`,
    },
    sideEffects: false,
    differsFromSpec: true,
  },
  {
    name: 'shares a namespace object across static and dynamic imports',
    files: {
      'index.js': `
        import * as ns from './values.js';
        import {other} from './other.js';
        export const result = import('./values.js').then(dynamic =>
          [ns === other, ns === dynamic, ns.value],
        );
      `,
      'other.js': `export * as other from './values.js';`,
      'values.js': `export const value = 42;`,
    },
    sideEffects: false,
    expected: [true, true, 42],
  },
  {
    name: 'does not hide early lexical reads in cycles',
    files: {
      'index.js': `
        import {read} from './reader.js';
        export const result = read();
      `,
      'reader.js': `
        import {early} from './cycle.js';
        export const answer = 42;
        export function read() { return early; }
      `,
      'cycle.js': `
        import {answer} from './reader.js';
        let early;
        try { early = answer; } catch (error) { early = error.name; }
        export {early};
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'does not discard getter or class static initialization effects',
    files: {
      'index.js': `
        import {trace} from './values.js';
        export const result = trace;
      `,
      'values.js': `
        export const trace = [];
        const receiver = {get value() { trace.push('getter'); }};
        export const unusedRead = receiver.value;
        export class UnusedClass {
          static value = trace.push('static field');
        }
      `,
    },
    expected: ['getter', 'static field'],
  },
  {
    name: 'lets the minifier remove a pure call after its export is stripped',
    files: {
      'index.js': `
        import {live} from './values.js';
        export const result = live;
      `,
      'values.js': `
        function value() { return 'DEAD_ANNOTATED_CALL'; }
        export const dead = /*#__PURE__*/ value();
        export const live = 42;
      `,
    },
    minify: true,
    expected: 42,
    removed: ['DEAD_ANNOTATED_CALL'],
  },
  {
    name: 're-exports a live import without binding a receiver to named calls',
    files: {
      'index.js': `
        import {current, isUnbound, advance} from './barrel.js';
        const before = current;
        advance();
        export const result = [before, current, isUnbound()];
      `,
      'barrel.js': `
        import {value} from './state.js';
        export {value as current};
        export {advance, isUnbound} from './state.js';
      `,
      'state.js': `
        'use strict';
        export let value = 1;
        export function advance() { value++; }
        export function isUnbound() { return this === undefined; }
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'keeps named imports visible to direct eval',
    files: {
      'index.js': `
        import {value} from './values.js';
        export const result = eval('value');
      `,
      'values.js': `export const value = 42;`,
    },
    expected: 42,
  },
  {
    name: 'observes mutations through a cyclic export-star graph',
    files: {
      'index.js': `
        import {read, update} from './barrel.js';
        const before = read();
        update();
        export const result = [before, read()];
      `,
      'barrel.js': `
        export * from './reader.js';
        export * from './state.js';
      `,
      'reader.js': `
        import {value} from './barrel.js';
        export function read() { return value; }
      `,
      'state.js': `
        export let value = 1;
        export function update() { value++; }
      `,
    },
    differsFromSpec: true,
  },
  {
    name: 'keeps live destructured export bindings',
    files: {
      'index.js': `
        import {live} from './values.js';
        export const result = live;
      `,
      'values.js': `
        export const {nested: {live = 42}} = {nested: {}};
        export const dead = 'DEAD_NEXT_TO_DESTRUCTURING';
      `,
    },
    sideEffects: false,
    expected: 42,
    removed: ['DEAD_NEXT_TO_DESTRUCTURING'],
  },
  {
    name: 'keeps named exports from a CommonJS star source',
    files: {
      'index.js': `
        import {live} from './barrel.js';
        export const result = live;
      `,
      'barrel.js': `
        export * from './common.js';
        export * from './esm.js';
      `,
      'common.js': `module.exports = {live: 42};`,
      'esm.js': `export const other = 'other';`,
    },
    sideEffects: false,
    expected: 42,
  },
  {
    name: 'keeps the namespace returned by dynamic import',
    files: {
      'index.js': `
        export const result = import('./values.js').then(values =>
          Object.keys(values).sort().map(key => values[key]),
        );
      `,
      'values.js': `
        export const first = 'first';
        export const second = 'second';
      `,
    },
    sideEffects: false,
    expected: ['first', 'second'],
  },
  {
    name: 'drops unread named and default imports of a side-effect-free module',
    files: {
      'index.js': `
        import unused, {value as ignored} from './values.js';
        export const result = 42;
      `,
      'values.js': `
        export const value = 'DEAD_UNREFERENCED_IMPORT';
        export default 'DEAD_DEFAULT_IMPORT';
      `,
    },
    sideEffects: false,
    expected: 42,
    removed: ['DEAD_UNREFERENCED_IMPORT', 'DEAD_DEFAULT_IMPORT'],
  },
  {
    name: 'evaluates an unread import if side effects are unknown',
    files: {
      'index.js': `
        import unused from './setup.js';
        export const result = globalThis.registered;
      `,
      'setup.js': `
        globalThis.registered = true;
        export default function unused() { return 'DEAD_SETUP_EXPORT'; }
      `,
    },
    expected: true,
    removed: ['DEAD_SETUP_EXPORT'],
  },
  {
    name: 'narrows static namespace reads but not receiver-sensitive calls',
    files: {
      'index.js': `
        import * as ns from './values.js';
        import * as api from './api.js';
        export const result = [ns.a, ns['b'], api.read()];
      `,
      'values.js': `
        export const a = 1;
        export const b = 2;
        export const dead = 'DEAD_NAMESPACE_MEMBER';
      `,
      'api.js': `
        export const hidden = 3;
        export function read() { return this.hidden; }
      `,
    },
    sideEffects: false,
    expected: [1, 2, 3],
    removed: ['DEAD_NAMESPACE_MEMBER'],
  },
  {
    name: 'drops transitive dependencies used only inside a dead exported function',
    files: {
      'index.js': `
        import {live} from './lib.js';
        export const result = live();
      `,
      'lib.js': `
        import {unused} from './helper.js';
        import {answer} from './answer.js';
        export function dead() { return unused(); }
        export function live() { return answer(); }
      `,
      'helper.js': `
        import {message} from './leaf.js';
        export function unused() { return message; }
      `,
      'leaf.js': `export const message = 'DEAD_TRANSITIVE_LEAF';`,
      'answer.js': `export function answer() { return 42; }`,
    },
    sideEffects: false,
    expected: 42,
    removed: ['DEAD_TRANSITIVE_LEAF'],
  },
  {
    name: 'preserves a namespace that escapes via dynamic import of a static dependency',
    files: {
      'index.js': `
        import {a} from './values.js';
        export const result = import('./values.js').then(ns => [a, ns.b]);
      `,
      'values.js': `export const a = 1; export const b = 2;`,
    },
    sideEffects: false,
    expected: [1, 2],
  },
  {
    name: 'does not renumber mixed require calls after dropping an ESM import',
    files: {
      'index.js': `
        import {ignored} from './unused.js';
        const cjs = require('./common.js');
        import {live} from './live.js';
        export const result = [cjs.value, live];
      `,
      'unused.js': `export const ignored = 'DEAD_BEFORE_REQUIRE';`,
      'common.js': `module.exports = {value: 41};`,
      'live.js': `export const live = 42;`,
    },
    sideEffects: false,
    expected: [41, 42],
    removed: ['DEAD_BEFORE_REQUIRE'],
  },
  {
    name: 'removes unused local, default, and aliased re-exports',
    files: {
      'index.js': `
        import {publicName} from './barrel.js';
        export const result = publicName();
      `,
      'barrel.js': `
        export {read as publicName, dead as unusedAlias} from './values.js';
      `,
      'values.js': `
        export function read() { return 'live value'; }
        export function dead() { return 'DEAD_REEXPORTED_FUNCTION'; }
        export default function () { return 'DEAD_DEFAULT_FUNCTION'; }
        const hidden = 'DEAD_LOCAL_ALIAS';
        export {hidden as unusedLocal};
      `,
    },
    expected: 'live value',
    removed: [
      'DEAD_REEXPORTED_FUNCTION',
      'DEAD_DEFAULT_FUNCTION',
      'DEAD_LOCAL_ALIAS',
    ],
  },
  {
    name: 'routes through nested stars and respects explicit export precedence',
    files: {
      'index.js': `
        import {chosen, other} from './barrel.js';
        export const result = [chosen, other];
      `,
      'barrel.js': `
        export * from './nested.js';
        export {chosen} from './explicit.js';
      `,
      'nested.js': `
        export * from './provider.js';
        export * from './unused.js';
      `,
      'provider.js': `
        export const other = 'from star';
        export const chosen = 'DEAD_SHADOWED_EXPORT';
      `,
      'explicit.js': `export const chosen = 'explicit';`,
      'unused.js': `export const notImported = 'DEAD_STAR_MODULE';`,
    },
    sideEffects: false,
    expected: ['explicit', 'from star'],
    removed: ['DEAD_SHADOWED_EXPORT', 'DEAD_STAR_MODULE'],
  },
  {
    name: 'preserves evaluation order through stars and package sideEffects globs',
    files: {
      'index.js': `
        import './setup.js';
        import {live} from './barrel.js';
        import './effects/explicit.js';
        export const result = [live, ...globalThis.treeShakeEvents];
      `,
      'setup.js': `globalThis.treeShakeEvents = [];`,
      'barrel.js': `
        export * from './effects/register.js';
        export * from './unused.js';
        export * from './value.js';
      `,
      'effects/register.js': `
        globalThis.treeShakeEvents.push('register');
        export function unused() { return 'DEAD_EFFECTFUL_MODULE_EXPORT'; }
      `,
      'effects/explicit.js': `globalThis.treeShakeEvents.push('explicit');`,
      'unused.js': `export const gone = 'DEAD_UNLISTED_MODULE';`,
      'value.js': `export const live = 42;`,
    },
    sideEffects: ['./setup.js', './effects/**'],
    expected: [42, 'register', 'explicit'],
    removed: ['DEAD_EFFECTFUL_MODULE_EXPORT', 'DEAD_UNLISTED_MODULE'],
  },
  {
    name: 'keeps used exports across a cycle through a star barrel',
    files: {
      'index.js': `
        import {read, update} from './barrel.js';
        const before = read();
        update();
        export const result = [before, read()];
      `,
      'barrel.js': `
        export * from './state.js';
      `,
      'state.js': `
        import {increment} from './helper.js';
        let value = 1;
        export function read() { return value; }
        export function update() { value = increment(value); }
        export function dead() { return 'DEAD_CYCLIC_EXPORT'; }
      `,
      'helper.js': `
        import './barrel.js';
        export function increment(value) { return value + 1; }
      `,
    },
    expected: [1, 2],
    removed: ['DEAD_CYCLIC_EXPORT'],
  },
  {
    name: 'preserves evaluation of star sources with overlapping exports',
    files: {
      'index.js': `
        import './setup.js';
        import {live} from './barrel.js';
        export const result = [live, ...globalThis.treeShakeEvents];
      `,
      'setup.js': `globalThis.treeShakeEvents = [];`,
      'barrel.js': `
        export * from './left.js';
        export * from './right.js';
      `,
      'left.js': `
        globalThis.treeShakeEvents.push('left');
        export const conflict = 1;
        export const live = 'live';
      `,
      'right.js': `
        globalThis.treeShakeEvents.push('right');
        export const conflict = 2;
      `,
    },
    expected: ['live', 'left', 'right'],
  },
  {
    name: 'keeps all exports of a namespace that is read dynamically',
    files: {
      'index.js': `
        import {values} from './barrel.js';
        function consume(namespace) {
          return Object.keys(namespace).sort().map(key => namespace[key]);
        }
        export const result = consume(values);
      `,
      'barrel.js': `export * as values from './values.js';`,
      'values.js': `
        export const first = 'first';
        export const second = 'second';
      `,
    },
    sideEffects: false,
    expected: ['first', 'second'],
  },
  {
    name: 'preserves effects of unused default expressions and initializers',
    files: {
      'index.js': `
        import './setup.js';
        import {live} from './values.js';
        export const result = [live, ...globalThis.treeShakeEvents];
      `,
      'setup.js': `globalThis.treeShakeEvents = [];`,
      'values.js': `
        export const live = 42;
        export const unused = globalThis.treeShakeEvents.push('initializer');
        export default globalThis.treeShakeEvents.push('default');
      `,
    },
    expected: [42, 'initializer', 'default'],
  },
  {
    name: 'preserves ESM exports observed by CommonJS require',
    files: {
      'index.js': `
        const exportsObject = require('./values.js');
        const key = 'second';
        module.exports = {result: [exportsObject.first, exportsObject[key]]};
      `,
      'values.js': `
        export const first = 'first';
        export const second = 'second';
      `,
    },
    expected: ['first', 'second'],
  },
  {
    name: 'does not discard an exception in an unused initializer',
    files: {
      'index.js': `
        import {live} from './values.js';
        export const result = live;
      `,
      'values.js': `
        export const live = 42;
        export const unused = (() => { throw new Error('initializer failed'); })();
      `,
    },
    error: 'initializer failed',
  },
  {
    deferSyntax: true,
    name: 'import defer: ns',
    files: {
      'index.js': `import './setup.js'; import defer * as ns from './v.js'; const before = globalThis.ev.length; export const result = [before, ns.a, globalThis.ev.length];`,
      'setup.js': `globalThis.ev=[];`,
      'v.js': `globalThis.ev.push(1); export const a=1; export const dead='DEAD_DEFER';`,
    },
    expected: [0, 1, 1],
  },
  {
    deferSyntax: true,
    name: 'import defer: unused',
    files: {
      'index.js': `import './setup.js'; import defer * as ns from './v.js'; export const result = globalThis.ev.length;`,
      'setup.js': `globalThis.ev=[];`,
      'v.js': `globalThis.ev.push(1); export const a=1;`,
    },
    expected: 0,
  },
  {
    deferSyntax: true,
    name: 'import defer: unused pure',
    sideEffects: false,
    files: {
      'index.js': `import defer * as ns from './v.js'; export const result = 1;`,
      'v.js': `export const a='deferred';`,
    },
    expected: 1,
  },
  {
    deferSyntax: true,
    name: 'import defer: reexport',
    files: {
      'index.js': `import './setup.js'; import {ns} from './b.js'; const n=globalThis.ev.length; export const result=[ns.a, globalThis.ev.length];`,
      'setup.js': `globalThis.ev=[];`,
      'b.js': `import defer * as ns from './v.js'; export {ns};`,
      'v.js': `globalThis.ev.push(1); export const a=1;`,
    },
    expected: [1, 1],
  },
  {
    name: 'string import names',
    files: {
      'index.js': `import {'x' as y, 'default' as d} from './v.js'; export const result=[y,d];`,
      'v.js': `export const x=1; export default 2; export const dead='DEAD_S';`,
    },
    expected: [1, 2],
    removed: ['DEAD_S'],
  },
  {
    name: 'still evaluates stars that provide no used names',
    files: {
      'index.js': `import './setup.js'; import {x} from './b.js'; export const result=[x, globalThis.ev];`,
      'setup.js': `globalThis.ev=[];`,
      'b.js': `export * from './first.js'; export {x} from './x.js'; export * from './last.js'; export * from './cjs.js';`,
      'first.js': `globalThis.ev.push('first'); export const a='DEAD_A';`,
      'x.js': `globalThis.ev.push('x'); export const x=1;`,
      'last.js': `globalThis.ev.push('last'); export const c='DEAD_C';`,
      'cjs.js': `globalThis.ev.push('cjs'); exports.d=1;`,
    },
    expected: [1, ['first', 'x', 'last', 'cjs']],
    removed: ['DEAD_A', 'DEAD_C'],
  },
  {
    name: 'evaluates a narrowed star in the same order',
    files: {
      'index.js': `import './setup.js'; import {x, a} from './b.js'; export const result=[x, a, globalThis.ev];`,
      'setup.js': `globalThis.ev=[];`,
      'b.js': `export {x} from './x.js'; export * from './last.js'; globalThis.ev.push('body');`,
      'x.js': `globalThis.ev.push('x'); export const x=1;`,
      'last.js': `globalThis.ev.push('last'); export const a=2; export const c='DEAD_C';`,
    },
    expected: [1, 2, ['x', 'last', 'body']],
    removed: ['DEAD_C'],
  },
  {
    name: 'explicit after star',
    files: {
      'index.js': `import * as ns from './b.js'; export const result=[ns.x, ns.y];`,
      'b.js': `export * from './v.js'; export {x} from './w.js';`,
      'v.js': `export const x=1; export const y=2;`,
      'w.js': `export const x=3;`,
    },
    expected: [3, 2],
  },
  {
    name: 'ambiguous named use through two stars',
    files: {
      'index.js': `import * as ns from './b.js'; export const result=[ns.x, ns.y];`,
      'b.js': `export * from './v.js'; export * from './w.js';`,
      'v.js': `export const x=1; export const y=2;`,
      'w.js': `export const x=3;`,
    },
    expected: [3, 2],
  },
  {
    name: 'cycle with eliminated barrel module',
    sideEffects: false,
    files: {
      'index.js': `import {a} from './barrel.js'; export const result=a();`,
      'barrel.js': `export {b} from './b.js'; export {a} from './a.js';`,
      'a.js': `import {c} from './barrel2.js'; export function a(){return c();}`,
      'b.js': `import {a} from './barrel.js'; export const b=()=>a();`,
      'barrel2.js': `export {c} from './c.js'; export {b} from './b.js';`,
      'c.js': `import {a} from './barrel.js'; export function c(){return typeof a;}`,
    },
    differsFromSpec: true,
  },
  {
    name: 'cycle eval order eager use, pure b dropped',
    sideEffects: false,
    files: {
      'index.js': `import {b} from './barrel.js'; export const result=b;`,
      'barrel.js': `export {A} from './a.js'; export {b} from './b.js';`,
      'a.js': `import {b} from './b.js'; export const A=b;`,
      'b.js': `import {A} from './a.js'; export const b=1; export const peek=()=>A;`,
    },
    expected: 1,
  },
  {
    name: 'default class/fn',
    files: {
      'index.js': `import C, {f} from './v.js'; export const result=[new C().v(), f()];`,
      'v.js': `export default class {v(){return 1}} export function f(){return 2} export function g(){return 'DEAD_G'}`,
    },
    expected: [1, 2],
    removed: ['DEAD_G'],
  },
  {
    name: 'cjs default+named',
    files: {
      'index.js': `import d, {n} from './c.js'; export const result=[d.n,n];`,
      'c.js': `module.exports={n:1};`,
    },
    expected: [1, 1],
  },
  {
    name: 'reassigned export',
    files: {
      'index.js': `import {count, inc} from './v.js'; const b=count; inc(); export const result=[b,count];`,
      'v.js': `export let count=0; export function inc(){count++;}`,
    },
    differsFromSpec: true,
  },
  {
    name: 'evaluates the source of an empty re-export',
    files: {
      'index.js': `import './barrel.js'; export const result = globalThis.evaluated;`,
      'barrel.js': `export {} from './effect.js';`,
      'effect.js': `globalThis.evaluated = true;`,
    },
    // The import/export transform alone drops `export {} from`.
    onlyCorrectWhenShaken: true,
    expected: true,
  },
];

const modes = [
  {inlineRequires: false, unstable_liveBindings: false},
  {inlineRequires: true, unstable_liveBindings: false},
  {inlineRequires: true, unstable_liveBindings: true},
];

async function run(code) {
  try {
    return {result: await execBundle(code).result};
  } catch (error) {
    return {error: error.message};
  }
}

// Tree shaking must not change what a bundle does. Cases marked
// `differsFromSpec` are ones where Metro's import/export transform departs from
// ES modules, with or without tree shaking.
test.each(cases)('$name', async testCase => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'metro-tree-shaking-')),
  );
  try {
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({sideEffects: testCase.sideEffects}),
    );
    for (const [file, contents] of Object.entries(testCase.files)) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, contents);
    }
    const config = await Metro.loadConfig({
      config: require.resolve('../metro.config.js'),
    });

    for (const {inlineRequires, unstable_liveBindings} of modes) {
      const build = unstable_treeShake =>
        Metro.runBuild(
          mergeConfig(config, {
            projectRoot: root,
            watchFolders: [...config.watchFolders, root],
            transformer: {
              ...(testCase.deferSyntax
                ? {
                    babelTransformerPath:
                      require.resolve('../importDeferTransformer'),
                  }
                : null),
              getTransformOptions: async () => ({
                transform: {experimentalImportSupport: true, inlineRequires},
              }),
              unstable_treeShake,
            },
          }),
          {
            entry: 'index.js',
            dev: false,
            minify: testCase.minify ?? false,
            customTransformOptions: {unstable_liveBindings},
          },
        );
      const baseline = await build(false);
      const shaken = await build(true);
      const outcome = await run(shaken.code);

      if (testCase.onlyCorrectWhenShaken) {
        expect(outcome).toEqual({result: testCase.expected});
      } else {
        expect(outcome).toEqual(await run(baseline.code));
      }
      // Inlining requires can change evaluation order by design.
      if (!testCase.differsFromSpec && !inlineRequires) {
        expect(outcome).toEqual(
          testCase.error == null
            ? {result: testCase.expected}
            : {error: testCase.error},
        );
      }
      for (const marker of testCase.removed ?? []) {
        if (!inlineRequires) {
          expect(baseline.code).toContain(marker);
        }
        expect(shaken.code).not.toContain(marker);
      }
    }
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
