/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @flow strict
 * @format
 * @oncall react_native
 */

/**
 * A minimal schema library for validating config.
 *
 * Schemas only check values, they never transform them, so a schema's type is
 * the type of the values it accepts. It is carried by the phantom `~type`
 * property and read back with `Infer`, so that a schema can be checked against
 * a hand-written type.
 */

type Path = ReadonlyArray<string | number>;

export type Issue =
  | Readonly<{kind: 'type', path: Path, expects: string, input: unknown}>
  | Readonly<{
      kind: 'unknown-key',
      path: Path,
      input: unknown,
      knownKeys: ReadonlyArray<string>,
    }>;

export type Schema<out T> = Readonly<{
  expects: string,
  // Returns whether `input` is valid, adding an issue for each problem found.
  // Unknown keys are reported as issues but don't make the input invalid.
  validate: (input: unknown, path: Path, issues: Array<Issue>) => boolean,
  // Phantom. Never set.
  '~type'?: T,
}>;

export type Infer<S> = S extends Schema<infer T> ? T : unknown;

export function isPlainObject(
  input: unknown,
): input is {readonly [key: string]: unknown} {
  return input != null && typeof input === 'object' && !Array.isArray(input);
}

function typeIssue(
  expects: string,
  input: unknown,
  path: Path,
  issues: Array<Issue>,
): false {
  issues.push({kind: 'type', path, expects, input});
  return false;
}

/**
 * A schema for values that pass `check`. The caller asserts that `check`
 * establishes `T`, e.g. for a function type only `typeof` can be checked.
 */
export function custom<T>(
  expects: string,
  check: (input: unknown) => boolean,
): Schema<T> {
  return {
    expects,
    validate: (input, path, issues) =>
      check(input) || typeIssue(expects, input, path, issues),
  };
}

export function string(): Schema<string> {
  return custom('string', input => typeof input === 'string');
}

export function number(): Schema<number> {
  return custom('number', input => typeof input === 'number');
}

export function boolean(): Schema<boolean> {
  return custom('boolean', input => typeof input === 'boolean');
}

export function literal<T extends string | number | boolean>(
  value: T,
): Schema<T> {
  return custom(JSON.stringify(value), input => input === value);
}

export function nullish<T>(schema: Schema<T>): Schema<?T> {
  return {
    expects: `${schema.expects} | null | undefined`,
    validate: (input, path, issues) =>
      input == null || schema.validate(input, path, issues),
  };
}

// Valid if any option is valid, keeping that option's unknown-key issues.
export function union<S extends Schema<unknown>>(
  options: ReadonlyArray<S>,
): Schema<Infer<S>> {
  const expects = options.map(option => option.expects).join(' | ');
  return {
    expects,
    validate: (input, path, issues) => {
      for (const option of options) {
        const optionIssues: Array<Issue> = [];
        if (option.validate(input, path, optionIssues)) {
          issues.push(...optionIssues);
          return true;
        }
      }
      return typeIssue(expects, input, path, issues);
    },
  };
}

export function array<T>(item: Schema<T>): Schema<ReadonlyArray<T>> {
  const expects = `Array<${item.expects}>`;
  return {
    expects,
    validate: (input, path, issues) => {
      if (!Array.isArray(input)) {
        return typeIssue(expects, input, path, issues);
      }
      let valid = true;
      for (let i = 0; i < input.length; i++) {
        valid = item.validate(input[i], [...path, i], issues) && valid;
      }
      return valid;
    },
  };
}

export function record<T>(
  value: Schema<T>,
): Schema<Readonly<{[key: string]: T}>> {
  const expects = `{[string]: ${value.expects}}`;
  return {
    expects,
    validate: (input, path, issues) => {
      if (!isPlainObject(input)) {
        return typeIssue(expects, input, path, issues);
      }
      let valid = true;
      for (const key of Object.keys(input)) {
        valid = value.validate(input[key], [...path, key], issues) && valid;
      }
      return valid;
    },
  };
}

/**
 * An object whose every key is optional, as in `Partial<...>`. A key whose
 * value is `undefined` is treated as absent.
 *
 * Keys missing from `entries` are allowed, but reported as 'unknown-key'
 * issues unless `unknownKeys` is 'ignore'.
 */
export function partialObject<
  E extends Readonly<{[key: string]: Schema<unknown>}>,
>(
  entries: E,
  options?: Readonly<{unknownKeys?: 'report' | 'ignore'}>,
): Schema<{readonly [K in keyof E]?: Infer<E[K]>}> {
  const knownKeys = Object.keys(entries);
  return {
    expects: 'object',
    validate: (input, path, issues) => {
      if (!isPlainObject(input)) {
        return typeIssue('object', input, path, issues);
      }
      let valid = true;
      for (const key of Object.keys(input)) {
        const value = input[key];
        if (Object.hasOwn(entries, key)) {
          // eslint-disable-next-line lint/strictly-null
          if (value !== undefined) {
            valid =
              entries[key].validate(value, [...path, key], issues) && valid;
          }
        } else if (options?.unknownKeys !== 'ignore') {
          issues.push({
            kind: 'unknown-key',
            path: [...path, key],
            input: value,
            knownKeys,
          });
        }
      }
      return valid;
    },
  };
}
