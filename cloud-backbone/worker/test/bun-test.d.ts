declare module 'bun:test' {
  export function describe(label: string, fn: () => void): void;
  export function test(label: string, fn: () => void | Promise<void>): void;
  export function it(label: string, fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;

  export interface ExpectMatchers<T> {
    toBe(expected: T): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toMatch(expected: RegExp | string): void;
    toHaveLength(expected: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeInstanceOf(ctor: unknown): void;
    toThrow(expected?: string | RegExp | Error | (abstract new (...args: never[]) => Error)): void;
    not: ExpectMatchers<T>;
    rejects: {
      toThrow(expected?: string | RegExp | Error | (abstract new (...args: never[]) => Error)): Promise<void>;
      toMatchObject(expected: Record<string, unknown>): Promise<void>;
    };
  }

  export function expect<T>(actual: T): ExpectMatchers<T>;
}

declare namespace Bun {
  interface BunFile {
    text(): Promise<string>;
    json(): Promise<unknown>;
    exists(): Promise<boolean>;
  }
  function file(path: string | URL): BunFile;
}
