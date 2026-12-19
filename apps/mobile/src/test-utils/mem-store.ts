/**
 * In-memory key/value double used for SecureStore AND AsyncStorage in tests.
 *
 * - Enforces the REAL expo-secure-store key predicate (`/^[\w.-]+$/`,
 *   verified against the published 58.0.4 JS) when `keyCheck` is set.
 * - `failNext(op, { committed })` injects a rejection; with `committed`
 *   the mutation LANDS first and then rejects (the uncertain-outcome case).
 * - `hold(op, key, gate)` suspends an operation until `gate` settles —
 *   deterministic promise barriers, never timers.
 * - `ops` records every call (`get:key`, `set:key`, `del:key`) so tests can
 *   assert exact mutation counts.
 */
export const isValidSecureStoreKey = (k: unknown): boolean =>
  typeof k === 'string' && /^[\w.-]+$/.test(k);

type Op = 'get' | 'set' | 'del';

interface InjectedFailure {
  op: Op;
  committed: boolean;
  err: Error;
}

export class MemStore {
  readonly ops: string[] = [];
  private nextFails: InjectedFailure[] = [];
  private holds = new Map<string, Promise<unknown>>();
  private readonly alwaysHolds = new Set<string>();

  constructor(
    readonly map: Map<string, string> = new Map(),
    private readonly options: { keyCheck?: boolean } = {},
  ) {}

  failNext(op: Op, { committed = false }: { committed?: boolean } = {}): void {
    this.nextFails.push({ op, committed, err: new Error(`${op} injected failure`) });
  }

  hold(op: Op, key: string, gate: Promise<unknown>): void {
    this.holds.set(`${op}:${key}`, gate);
  }

  /** Suspends EVERY matching operation until `release()` — for permanently hung-store tests. */
  holdAlways(op: Op, key: string): void {
    this.alwaysHolds.add(`${op}:${key}`);
  }
  release(): void {
    this.alwaysHolds.clear();
  }

  private check(key: string): void {
    if (this.options.keyCheck && !isValidSecureStoreKey(key)) {
      throw new Error(
        'Invalid key provided to SecureStore. Keys must not be empty and contain only alphanumeric characters, ".", "-", and "_".',
      );
    }
  }

  private take(op: Op): InjectedFailure | null {
    const i = this.nextFails.findIndex((f) => f.op === op);
    return i < 0 ? null : this.nextFails.splice(i, 1)[0]!;
  }

  private async run<T>(op: Op, key: string, fn: () => T): Promise<T> {
    this.check(key);
    this.ops.push(`${op}:${key}`);
    const gate = this.holds.get(`${op}:${key}`);
    if (gate) {
      this.holds.delete(`${op}:${key}`);
      await gate;
    }
    if (this.alwaysHolds.has(`${op}:${key}`)) await new Promise<never>(() => {});
    const failure = this.take(op);
    if (failure && !failure.committed) throw failure.err;
    const result = fn();
    if (failure) throw failure.err;
    return result;
  }

  /** Count of recorded mutating operations (set/del). */
  get mutations(): number {
    return this.ops.filter((o) => o.startsWith('set:') || o.startsWith('del:')).length;
  }

  // expo-secure-store surface
  getItemAsync = (k: string) => this.run('get', k, () => this.map.get(k) ?? null);
  setItemAsync = (k: string, v: string) =>
    this.run('set', k, () => void this.map.set(k, String(v)));
  deleteItemAsync = (k: string) => this.run('del', k, () => void this.map.delete(k));
  isAvailableAsync = async () => true;

  // AsyncStorage surface
  getItem = (k: string) => this.run('get', k, () => this.map.get(k) ?? null);
  setItem = (k: string, v: string) => this.run('set', k, () => void this.map.set(k, String(v)));
  removeItem = (k: string) => this.run('del', k, () => void this.map.delete(k));
}

export const deferred = <T = void>() => {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Flush microtasks + one macrotask so chained promise continuations settle. */
export const flush = () => new Promise<void>((r) => setImmediate(r));

/** Poll a predicate across microtask/macrotask turns (no wall-clock sleeps). */
export async function waitFor(test: () => boolean, turns = 200): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (test()) return;
    await flush();
  }
  throw new Error('waitFor: condition never became true');
}
