# metro-fuzz

A fuzzer that holds Metro to one standard: **whatever a server has been
through, what it serves must be what a fresh build serves.**

It generates projects, configurations and sequences of edits, and runs them
against real Metro servers on real files, with real watchers, workers, caches,
restarts and HMR clients. It compares everything the servers serve with what a
freshly started server serves for the same files. When something differs, it
shrinks the scenario to a minimal reproduction and writes a report.

It is _zero-knowledge_: it encodes Metro's documented behaviour, never a list
of known bugs. Every check cites the documentation it relies on, which the
`properties` command lists. The generators produce inputs a user might write,
or might write by mistake, without aiming at any particular code path.

## Before you start

- A checkout of the Metro repository, with `yarn install` run at its root. The
  commands below run from that root.
- Linux or macOS. The fuzzer hasn't been tried on Windows.
- Each scenario runs two to four Metro processes and their workers, in a
  directory of its own under the system's temporary directory (`TMPDIR`). Allow
  a CPU core per job, at least 2 GiB of memory per job, and a fast disk for
  `TMPDIR`.
- Watchman is optional. Servers that the scenario says use it do so when it is
  installed and agrees to watch the scenario's directories.

## Running a campaign

```sh
node private/metro-fuzz/src/cli.js fuzz --out out --jobs 8 --duration 3600
```

This runs random scenarios for an hour, 8 at a time:

- `--jobs` is how many scenarios run at once. It defaults to a quarter of the
  CPUs.
- Without `--duration`, it runs until you stop it with Ctrl-C. A stopped
  campaign keeps every report it has written, but may leave the directories of
  the scenarios it was running in `TMPDIR` (`metro-fuzz-*`).
- It prints a line for each new failure. `--stats <file>` also appends
  progress as JSON lines: scenarios run, distinct behaviours seen, corpus size,
  failures, and bundles and errors compared.
- `--corpus out/corpus` starts from an earlier campaign's corpus. Its inputs
  run first, then the campaign mutates them. The option can be repeated.
- `--known <file>` ignores failures you already know about: one signature per
  line, from the top of their reports. Lines starting with `#` are comments.
- `--shrink-runs <n>` is how many runs to spend shrinking each new failure
  (default 200, `0` to skip shrinking).

The `help` command lists every command and option.

## What a campaign writes

```
out/
  corpus/<sha1>.bin   inputs that made Metro do something no earlier input did
  failures/<id>/      one directory for each distinct failure:
    README.md         the report
    failure.json      the property, signature, message and step of the failure
    scenario.json     the scenario that failed, as generated
    minimized.json    the same failure from a smaller scenario, once shrunk
    input.bin         the input the scenario was decoded from
    log.txt           what the runner did, step by step
```

A report is written as soon as a failure is found and rewritten once shrinking
ends, so `minimized.json` may be missing while a campaign is still shrinking.

## Reading a report

A report's title is the failure's _signature_: the property that failed, then
a coarse description of how it failed, such as
`never-crashes:TypeError: Cannot read properties of undefined`. Failures with
the same signature count as one.

The report then gives:

- **Expected** and **Basis**: what Metro should have done, and the
  documentation that says so. The `properties` command lists them all.
- **What happened**: the step after which the failure was seen, and the
  difference or error.
- **Scenario**: the servers under test and the options that differ between
  them, the bundles compared, the initial files and every step.

Steps are numbered from 1 and name servers by number from 0 (`subject-0` is
the first). A `settle` step is where the runner compares every server with a
fresh one, so most failures are seen after one. Failures seen once every step
has run, such as a server that doesn't exit when closed, count as seen after
the last step.

## Reproducing a failure

```sh
node private/metro-fuzz/src/cli.js run out/failures/<id>/minimized.json
```

`run` prints a `FAILURE <signature>` line for each failure and exits with 1, or
exits with 0 if nothing fails. It takes `scenario.json`, `minimized.json` or an
input file such as `input.bin` or a corpus entry. Some failures depend on
timing: run a scenario a few times before concluding that it passes.

`print <file>` describes a scenario or input without running it.

To look around after a run, add `--keep`. The scenario's directory then stays
in place, and `run` prints its path. It holds:

- `project/`: the project root, as it was at the end. Every server loaded its
  `metro.config.js`.
- `shared/`: a folder the configuration may add to `watchFolders`.
- `outside/`: a directory Metro isn't told about.
- `.fuzz-state/`: the servers' caches, and `transform-cache.jsonl`, a log of
  every transform cache read and write.

You can run Metro on the kept project yourself. Its `metro.config.js` loads
the fuzzer's configuration code from `METRO_FUZZ_PLUGIN_ROOT`:

```sh
cd <kept directory>/project
METRO_FUZZ_PLUGIN_ROOT=<metro>/private/metro-fuzz node <metro>/packages/metro/src/cli.js serve
```

## Shrinking a failure further

```sh
node private/metro-fuzz/src/cli.js shrink out/failures/<id>/minimized.json --runs 500 --out shrunk
```

`shrink` writes a new report to `--out`. It preserves the scenario's first
failure, or the one given by `--signature`.

## How it works

```
input bytes ──decode──▶ scenario ──run──▶ observations ──check──▶ failures
     ▲                     │                                        │
     └──mutate─── corpus ◀─┘ (inputs that did something new)        ├─▶ shrink ─▶ report
```

**Inputs and choices** (`src/Choices.js`). Every random decision is drawn from
a byte string. An input therefore always decodes to the same scenario, byte
mutations are structural mutations, and running out of bytes means "the
simplest choice": an empty list, the first option, `false`.

**Scenarios** (`src/scenario/`) are plain JSON, readable on their own:

- `config`: the project's Metro configuration, as a choice for each fuzzed
  option, named by its path in Metro's configuration. An option the scenario
  doesn't name takes Metro's default. `src/scenario/config.js` says what each
  choice stands for, function-valued options included. Every server loads the
  project's `metro.config.js` with `loadConfig`, as the CLI does.
- `subjects`: the servers under test, each with options documented to affect
  only performance: the watcher backend, worker count and kind, transform and
  file map caches, lazy SHA-1. They must all serve what a fresh build serves.
- `targets`: the bundles to compare (entry point, platform, `dev`, `minify`,
  `lazy`, …), and `cli`: `metro build` and `metro get-dependencies` commands.
- `files`: the initial tree. The project root sits beside a watch folder and a
  directory Metro isn't told about. It holds packages with `exports` and
  `browser` fields, symlinks, platform-specific files, assets, Haste modules
  and Babel configuration. File contents are mostly valid modules, alongside
  a catalogue of inputs meant to knock Metro off its happy path: syntax and
  semantic errors, reserved strings, conflict markers, odd encodings and names.
- `steps`: what happens, in order: edits written in place, by rename or in
  two halves; removals, renames, symlinks, `touch` and `chmod`; requests left
  in flight or abandoned; servers killed and restarted; configuration edits;
  apps connecting over HMR; and `settle`, which checks everything.

**Running** (`src/run/`). Each server runs in a child process
(`host.js`), so it can be killed or crash without taking the fuzzer with it.
At each `settle`, the runner:

1. writes a new file into each watched root and waits for each subject to serve
   it, which a server does only once its file map holds the file;
2. starts a _reference_ server, a fresh build that reads no cache and watches
   nothing;
3. asks every server the same questions (`probes.js`): each bundle with its
   source map, the same bundle as a multipart response, its `.assets` and
   `/symbolicate`, `If-Modified-Since` with the last `Last-Modified`, and the
   CLI commands;
4. compares the answers (`src/check/`). Bundles are compared in canonical form:
   modules named by path rather than by their opaque, server-assigned ids;
5. waits for every connected app to apply every HMR update, and compares what
   it renders with what a freshly loaded app renders.

A difference that persists through retries, each after a fresh confirmation
that the subject is up to date, is a failure.

**HMR apps** (`src/hmr/HmrApp.js`). A canonical HMR client: it loads a
development bundle into its own realm, keeps it up to date over `/hot` with
`metro-runtime`'s own `HMRClient`, lets React Refresh's runtime decide what
an update can do, and reloads when the runtime or the server says it must, as
React Native does. Generated modules keep to Fast Refresh's assumptions, so a
live app must render exactly what a fresh one does.

**Searching** (`src/search/`). The fuzzer keeps inputs whose runs did
something no earlier run did (a new kind of build outcome, file system error
or server event) and mutates them. It deduplicates failures by signature.

**Shrinking** (`src/search/shrink.js`) knows nothing about the failure. It
removes steps, files, servers and bundles, removes lines from files, and
returns configuration options to Metro's defaults, keeping each change after
which the scenario still fails with the same signature.

## Extending it

The architecture is meant to grow with every new dimension of correctness.
Each extension touches a few small, independent places:

- **A new kind of file content**: add it to `src/scenario/content.js`.
- **A new or changed Metro configuration option**: follow the checklist at the
  top of `src/scenario/config.js`. Its test fails until every option in
  Metro's default configuration is either fuzzed or listed with the reason it
  isn't.
- **A new kind of step**: add it to `Step` (`src/scenario/types.js`), generate
  it in `src/scenario/generate.js`, run it in `ScenarioRun.step`
  (`src/run/runScenario.js`) and describe it in `describeStep`.
- **A new probe or property**: observe it in `src/run/probes.js`, compare it in
  `src/check/checks.js`, and document it in `src/check/properties.js`, citing
  the documentation that makes it an expectation.

Rules that keep the fuzzer honest:

- A property must follow from Metro's documentation (or from what any server
  must do), never from a known bug. If the documentation doesn't say, document
  the behaviour first.
- Normalize an observation only for a documented reason, such as opaque
  module ids or which of several errors a failed build reports.
- Draw every random decision from `Choices`, inside the `list()` element that
  uses it, so that inputs replay exactly and shrink well.
