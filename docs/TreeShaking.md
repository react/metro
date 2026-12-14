---
id: tree-shaking
title: Tree Shaking
---

_Tree shaking_ removes unused exports and, in some cases, whole modules from a [bundle](./Bundling.md). For example, if you import one function from a package's entry point, Metro may be able to leave out the files that implement the package's other functions.

:::info

Tree shaking is experimental and disabled by default. To try it, set [`transformer.unstable_treeShake`](./Configuration.md#unstable_treeshake-experimental) to `true` in your Metro config and build a complete production bundle (`dev: false`). You won't see the difference in a development bundle.

:::

## What Metro can remove

Suppose a package called `shapes` has this entry point:

```js
// shapes/index.js
export {circle} from './circle';
export {square} from './square';
```

Your app only uses `circle`:

```js
// App.js
import {circle} from 'shapes';

render(circle(12));
```

If nothing else uses `square`, Metro can remove the `square` export from `shapes/index.js`. But importing `shapes` also runs `square.js`, even if you never call `square()`. If `square.js` registers a drawing tool when it runs, leaving it out would change what your app does.

If the package declares that its files have no [side effects](#side-effects), and nothing else imports `square.js`, Metro can leave `square.js` out of the bundle altogether. The result is equivalent to this entry point:

```js
// shapes/index.js
export {circle} from './circle';
```

The same applies to dependencies of `square.js`. For example, if only `square.js` uses a helper from `corners.js`, Metro can now leave out `corners.js` too.

## Side effects

A module has a _side effect_ if running it does something observable besides providing its exports, e.g. installing a polyfill or registering an event listener. What matters is what happens when the module runs, not what happens when you call a function it exports.

Metro uses the `"sideEffects"` field in the package's `package.json` to decide whether it can skip running a module:

- **Omitted or `true`**: Metro assumes the module may have side effects.
- **`false`**: The package declares that none of its files have side effects.
- **An array of glob patterns**: Only matching files are declared to have side effects. Patterns are relative to the package root. A pattern without a slash matches a file name at any depth.

For example, if `shapes` installs its drawing tools in `register.js` at the package root and has polyfills in a separate directory, it can declare:

```json
{
  "sideEffects": ["./register.js", "./polyfills/**/*.js"]
}
```

:::caution

Metro keeps an explicit side-effect import such as `import 'shapes/register'` when the importing module stays in the bundle, even with `"sideEffects": false`. But if `square.js` registers a tool when it runs and is only re-exported by `shapes/index.js`, declaring it side-effect-free can cause Metro to remove the registration along with the unused `square` export.

:::

## How Metro finds used exports

Metro still [resolves and transforms](./Concepts.md#resolution) the dependencies of the entry point. Tree shaking happens before [serialization](./Concepts.md#serialization), so it can reduce the size of the bundle without reducing the number of files Metro needs to read.

1. When transforming an ES module, Metro records its imports, exports and references to imported names. For example, if a named import is only used inside an unused exported function, Metro may be able to remove both. It defers converting the module's `import` and `export` statements to runtime code.
2. With the complete [dependency graph](./Concepts.md#dependency-graph), Metro follows uses of imported names through re-exports. It repeats the analysis until removing unused modules no longer makes other exports or modules unused.
3. Metro's workers finish transforming the remaining ES modules, omitting unused exports and generating code and source maps for the bundle. Metro can [cache](./Caching.md) this work separately from the initial transform.

For example, if `shapes` uses `export * from './circle'` and `export * from './square'`, Metro can follow `circle` to `circle.js` when it can tell that only `circle.js` provides that name. An explicit re-export takes precedence over `export *`. If Metro can't tell which module provides a name, it keeps the possible sources.

An import refers to the exported _binding_, not a copy of its value. If a module exports `let count` and later updates it, code that imports `count` should see the update, even through a re-export. Metro also checks for dependency cycles, where a module can read another module's exports before it finishes running. For example, reading an exported `let` before its declaration runs must throw a `ReferenceError`, not return `undefined`.

:::note

Metro runs each module in a [wrapper function](./Bundling.md#modules). If a cycle causes you to read `ns.x` before the module imported as `ns` has started running, Metro throws a `ReferenceError` rather than running the module early. This differs from native ES modules for hoisted functions and `var` exports, which can be read before the module runs.

:::

## Why an export is still in the bundle

Metro needs to know which exports a module's callers can access. For example:

```js
import * as shapes from 'shapes';

const draw = shapes.circle;
render(draw(12));
```

Here Metro can tell that only `circle` is read. It can do the same for `shapes['circle']`. It keeps all the exports if you:

- Look up a name at runtime, e.g. `shapes[name]`.
- Pass the namespace to another function, e.g. `registerTools(shapes)`.
- Call `shapes.circle()` as a method, since `circle` can access other exports through `this`.
- Load the package with `require('shapes')` or `import('shapes')`.

If a custom Babel transform has already converted `import` statements to `require()` calls, Metro can't use those imports to narrow the set of exports either.

## Building a bundle from a graph

If you build a graph and serialize it yourself, use `await server.unstable_buildGraphForSerialization(bundleOptions)` instead of a raw graph API. Use the returned `{prepend, graph}` for both the bundle and its source map.

Include the returned prelude before the modules. It defines helpers that the modules share. If you're building a bundle without the prelude, pass `modulesOnly: true` so Metro generates self-contained module factories instead.
