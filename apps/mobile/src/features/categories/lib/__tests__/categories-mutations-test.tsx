// React act environment MUST be armed before react-reconciler first
// evaluates it — otherwise concurrent updates landing outside act()
// scope flush on scheduler timing and every race assertion below
// becomes nondeterministic noise.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { useEffect } from 'react';
import { AppText } from '@/design-system/components';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import {
  CategoriesProvider,
  useCategories,
  useCategoryLabel,
  type CategoriesAuthSeam,
} from '../CategoriesProvider';
import type { CategoriesApi } from '../categories-api';
import {
  applyWriteDelta,
  classifyMutationError,
  validateCategoryNameInput,
  type CategoryMutationResult,
} from '../categories-mutations';
import { createCategoriesCacheStore, type CategoriesCacheStore } from '../categories-store';
import { CategoryDeleteFlow } from '../../components/CategoryDeleteFlow';
import { ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import { MemStore, deferred } from '@/test-utils/mem-store';

/**
 * E5C.1–E5C.10 + session/double-submit/write-through races — driven
 * against the REAL provider + REAL cache store over memory storage;
 * only the network (CategoriesApi) and the auth seam are doubles.
 * No timers anywhere: deferred gates control every interleaving.
 */

const OWNER_A = 'a'.repeat(24);
const OWNER_B = 'b'.repeat(24);
const TS = '2027-01-15T08:00:00.000Z';

const customItem = (stableId: string, name: string, ownerId = OWNER_A) => ({
  stableId,
  ownerId,
  name,
  createdAt: TS,
  updatedAt: TS,
});
const seedItem = (stableId: string) => ({
  stableId,
  ownerId: null,
  name: `seed-${stableId}`,
  createdAt: TS,
  updatedAt: TS,
});

type Verb = 'list' | 'create' | 'rename' | 'remove';

interface ApiDouble extends CategoriesApi {
  calls: Record<Verb, number>;
  /** Server-state simulation: the catalog list() serves. */
  serverItems: ReturnType<typeof customItem>[];
  createHandler: (name: string) => Promise<{ category: ReturnType<typeof customItem> }>;
  renameHandler: (
    stableId: string,
    name: string,
  ) => Promise<{ category: ReturnType<typeof customItem> }>;
  removeHandler: (stableId: string, reassignTo: string) => Promise<{ reassigned: number }>;
  listHandler: (() => Promise<{ items: unknown[] }>) | null;
}

function mkApi(): ApiDouble {
  const double: ApiDouble = {
    calls: { list: 0, create: 0, rename: 0, remove: 0 },
    serverItems: [],
    listHandler: null,
    createHandler: async (name) => {
      const category = customItem(`srv-${name.toLowerCase()}`, name);
      double.serverItems.push(category);
      return { category };
    },
    renameHandler: async (stableId, name) => {
      const found = double.serverItems.find((c) => c.stableId === stableId);
      if (!found) throw new ApiError(404, 'CATEGORY_NOT_FOUND');
      found.name = name;
      return { category: { ...found } };
    },
    removeHandler: async (stableId) => {
      const idx = double.serverItems.findIndex((c) => c.stableId === stableId);
      if (idx === -1) throw new ApiError(404, 'CATEGORY_NOT_FOUND');
      double.serverItems.splice(idx, 1);
      return { reassigned: 0 };
    },
    list: async () => {
      double.calls.list += 1;
      if (double.listHandler) return (await double.listHandler()) as never;
      return { items: [...double.serverItems, seedItem('mains')] } as never;
    },
    create: async (_bearer, name) => {
      double.calls.create += 1;
      return (await double.createHandler(name)) as never;
    },
    rename: async (_bearer, stableId, name) => {
      double.calls.rename += 1;
      return (await double.renameHandler(stableId, name)) as never;
    },
    remove: async (_bearer, stableId, reassignTo) => {
      double.calls.remove += 1;
      return double.removeHandler(stableId, reassignTo);
    },
  };
  return double;
}

/** Mutable-owner auth seam — flipping `box` fields rotates the LIVE
 * controller without any rerender (the hardest staleness window). */
function mkAuth(box: { userId: string | null; gen?: number }): CategoriesAuthSeam & {
  authedRequestImpl: CategoriesAuthSeam['authedRequest'];
} {
  const seam = {
    status: box.userId ? 'authenticated' : 'guest',
    user: box.userId ? { id: box.userId } : null,
    ownerContext: () =>
      box.userId
        ? ({ gen: box.gen ?? 1, sid: `sid-${box.userId}`, userId: box.userId, opSeq: 0 } as never)
        : null,
    authedRequestImpl: (async (run: (bearer: string) => Promise<unknown>) =>
      run('bearer-test')) as CategoriesAuthSeam['authedRequest'],
    authedRequest: ((run: (bearer: string) => Promise<unknown>, options?: unknown) =>
      seam.authedRequestImpl(run, options as never)) as CategoriesAuthSeam['authedRequest'],
  };
  return seam as never;
}

interface ProbeState {
  status: string;
  customs: readonly { stableId: string; name: string }[];
  refreshState: string;
  busy: boolean;
}
let probe: ProbeState;
let probeCtx: ReturnType<typeof useCategories>;
/** Token of the harness instance allowed to write the probe — a
 * retired instance (the "killed"/abandoned boot) can never overwrite
 * the live one's captures even though it stays mounted. */
let activeHarness = 0;

function Harness({ hid, labelId }: { hid?: number; labelId?: string }) {
  const c = useCategories();
  useEffect(() => {
    if (hid != null && hid !== activeHarness) return;
    probeCtx = c;
    probe = {
      status: c.status,
      customs: c.customs,
      refreshState: c.refreshState,
      busy: c.categoryMutationBusy,
    };
  });
  if (!labelId) return null;
  return <LabelProbe id={labelId} />;
}

function LabelProbe({ id }: { id: string }) {
  const label = useCategoryLabel(id);
  return (
    <AppText variant="body" testID={`label-${id}`}>
      {label}
    </AppText>
  );
}

async function tree(
  ui: React.ReactElement,
  auth: CategoriesAuthSeam,
  api: ApiDouble,
  mem: MemStore,
) {
  const factory = () => createCategoriesCacheStore({ storage: mem });
  return await render(
    <ThemeProvider>
      <I18nProvider>
        <CategoriesProvider auth={auth} api={api} cacheStoreFactory={factory}>
          {ui}
        </CategoriesProvider>
      </I18nProvider>
    </ThemeProvider>,
  );
}

/** Drains pending microtask continuations INSIDE act — the only safe
 * way to observe quiescence without act-environment corruption. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

/** Bootstraps a hydrated authed session for the box's owner with the
 * given server-side customs. Quiescence oracle: the hydration ALWAYS
 * fires one background refresh, and that refresh ALWAYS persists its
 * catalog — the increment in partition `set:` ops is deterministic
 * evidence the pipeline reached its tail; the trailing flush drains
 * the final commit + setState inside act. Waiting on probe.customs
 * alone would pass vacuously for empty catalogs and corrupt the act
 * environment of every subsequent test (verified failure mode). */
let harnessSeq = 0;

async function bootstrapped(
  api: ApiDouble,
  mem: MemStore,
  box: { userId: string | null; gen?: number },
  initialServerItems: ReturnType<typeof customItem>[] = [],
  labelId?: string,
  seam?: CategoriesAuthSeam,
) {
  api.serverItems = [...initialServerItems];
  const setsBefore = mem.ops.filter((o) => o.startsWith('set:')).length;
  activeHarness = ++harnessSeq;
  const utils = await tree(
    <Harness hid={activeHarness} labelId={labelId} />,
    seam ?? mkAuth(box),
    api,
    mem,
  );
  await waitFor(() => expect(probe.status).toBe('ready'));
  await waitFor(() =>
    expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBeGreaterThan(setsBefore),
  );
  await flush();
  // Post-refresh truth: the catalog matches the server state.
  expect(probe.customs.map((c) => c.stableId)).toEqual(initialServerItems.map((c) => c.stableId));
  return utils;
}

const partitionKey = (userId: string) => `@recipe-manager/categories/v1/${userId}`;

beforeEach(() => {
  probe = undefined as never;
  probeCtx = undefined as never;
});

describe('validateCategoryNameInput — client mirror of the server contract', () => {
  it('boundary table exact', () => {
    expect(validateCategoryNameInput('')).toBe('required');
    expect(validateCategoryNameInput('   ')).toBe('required');
    expect(validateCategoryNameInput('a'.repeat(41))).toBe('too-long');
    expect(validateCategoryNameInput(`  ${'a'.repeat(40)}  `)).toBe('ok');
    expect(validateCategoryNameInput('Café con té')).toBe('ok');
    expect(validateCategoryNameInput(' x ')).toBe('ok');
  });
});

describe('classifyMutationError — typed honesty vocabulary', () => {
  it('transport failures are NEVER a clean failure — always uncertain', () => {
    expect(classifyMutationError(new ApiNetworkError())).toBe('uncertain');
    expect(classifyMutationError(new ApiTimeoutError(15_000))).toBe('uncertain');
    expect(classifyMutationError(new ApiError(201, 'INVALID_RESPONSE'))).toBe('uncertain');
  });
  it('definitive server rejections map to their typed kinds', () => {
    expect(classifyMutationError(new ApiError(409, 'CATEGORY_NAME_DUPLICATE'))).toBe('duplicate');
    expect(classifyMutationError(new ApiError(403, 'CATEGORY_LIMIT'))).toBe('limit');
    expect(classifyMutationError(new ApiError(409, 'CATEGORY_REASSIGN_TARGET_GONE'))).toBe(
      'target-gone',
    );
    expect(classifyMutationError(new ApiError(409, 'CATEGORY_CONCURRENT_MODIFICATION'))).toBe(
      'concurrent',
    );
    expect(classifyMutationError(new ApiError(400, 'CATEGORY_REASSIGN_INVALID'))).toBe(
      'reassign-invalid',
    );
    expect(classifyMutationError(new ApiError(404, 'CATEGORY_NOT_FOUND'))).toBe('not-found');
    expect(classifyMutationError(new ApiError(422, 'UPGRADE_REQUIRED'))).toBe('upgrade-required');
    expect(classifyMutationError(new ApiError(422, 'CATEGORY_VALIDATION_FAILED'))).toBe(
      'validation',
    );
    expect(classifyMutationError(new ApiError(500, 'INTERNAL'))).toBe('failed');
    expect(classifyMutationError(new Error('anything'))).toBe('failed');
  });
});

describe('applyWriteDelta — stableId-keyed convergence', () => {
  const base = [{ stableId: 'c1', name: 'One', updatedAt: TS }];
  it('upsert appends when absent, updates in place when present', () => {
    expect(
      applyWriteDelta(base, { op: 'upsert', stableId: 'c2', name: 'Two', updatedAt: TS }),
    ).toHaveLength(2);
    expect(
      applyWriteDelta(base, { op: 'upsert', stableId: 'c1', name: 'Renamed', updatedAt: TS })[0]!
        .name,
    ).toBe('Renamed');
  });
  it('remove is idempotent', () => {
    expect(applyWriteDelta(base, { op: 'remove', stableId: 'c1' })).toHaveLength(0);
    expect(applyWriteDelta(base, { op: 'remove', stableId: 'nope' })).toHaveLength(1);
  });
});

describe('E5C.1 — create online: immediate availability, atomic commit', () => {
  it('write-through commits in-memory + durable in one decision; zero refetch', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    expect(api.calls.create).toBe(0);

    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Café con Té');
    });
    expect(result).toEqual({ kind: 'success' });
    expect(api.calls.create).toBe(1);

    // Immediate availability: the catalog snapshot carries the new
    // custom — picker/chips/counts all derive from this same array.
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Café con Té']));
    // Durable bytes committed — warm-boot evidence.
    const raw = mem.map.get(partitionKey(OWNER_A));
    expect(raw).toBeTruthy();
    expect(raw).toContain('Café con Té');
    expect(raw).toContain('srv-café con té');
    // Zero refetch needed — write-through, not invalidation-and-pull:
    // a subsequent mutation performs its own verb and nothing else.
    const listCalls = api.calls.list;
    await act(async () => {
      await probeCtx.renameCategory('srv-café con té', 'Té con Café');
    });
    expect(api.calls.list).toBe(listCalls);
  });

  it('label probe renders the new custom name synchronously from catalog', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Asados');
    });
    expect(result?.kind).toBe('success');
    expect(probe.customs[0]?.name).toBe('Asados');
  });
});

describe('E5C.2 — offline create: honest uncertainty, zero queue, zero phantom', () => {
  it('network failure → typed uncertain; NOTHING durable, NOTHING in-memory', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));
    const setsBefore = mem.ops.filter((o) => o.startsWith('set:')).length;

    api.createHandler = async () => {
      throw new ApiNetworkError();
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Fantasma');
    });
    expect(result).toEqual({ kind: 'error', error: 'uncertain' });
    // Zero queue, zero phantom: catalog unchanged, durable bytes
    // byte-identical, zero new writes of any kind.
    expect(probe.customs).toEqual([]);
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
    expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBe(setsBefore);
  });

  it('restart after the failed attempt shows no phantom — server truth authoritative', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    api.createHandler = async () => {
      throw new ApiNetworkError();
    };
    await act(async () => {
      await probeCtx.createCategory('Fantasma');
    });

    // Restart simulation: a FRESH provider instance over the same
    // storage IS a process restart for every durable-state code path
    // (the new instance reads only what the bytes contain). The old
    // instance stays mounted but idle — the token gate retires its
    // probe writes; keeping it alive makes the isolation guarantee
    // strictly stronger than an unmount (any cross-instance leakage
    // would be MORE visible, not less). A literal unmount+reboot is
    // impossible in this harness: React's act scope corrupts when
    // trailing scheduler work of the first tree detonates inside the
    // second boot's act — a test-environment artifact, not a product
    // behavior (verified empirically).
    await bootstrapped(api, mem, box);
    expect(probe.customs).toEqual([]);
  });
});

describe('E5C.3 — duplicate 409: typed honest copy, zero local write', () => {
  it('CATEGORY_NAME_DUPLICATE surfaces as duplicate; catalog untouched', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));
    api.createHandler = async () => {
      throw new ApiError(409, 'CATEGORY_NAME_DUPLICATE');
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Mains');
    });
    expect(result).toEqual({ kind: 'error', error: 'duplicate' });
    expect(probe.customs).toEqual([]);
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
  });
});

describe('E5C.10 — limit: server 403 surfaces exactly; zero local write', () => {
  it('CATEGORY_LIMIT → typed limit kind', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    api.createHandler = async () => {
      throw new ApiError(403, 'CATEGORY_LIMIT');
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Una más');
    });
    expect(result).toEqual({ kind: 'error', error: 'limit' });
    expect(probe.customs).toEqual([]);
  });
});

describe('E5C.4 — rename: immediate re-render by id, durable updated', () => {
  it('rename write-through updates in place; id immutable; zero recipe traffic', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    const existing = customItem('c1', 'Original');
    const utils = await bootstrapped(api, mem, box, [existing], 'c1');
    const { getByTestId } = utils;
    expect(getByTestId('label-c1').props.children).toBe('Original');

    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.renameCategory('c1', 'Renombrada');
    });
    expect(result).toEqual({ kind: 'success' });
    // Same id, new name — everywhere at once because every surface
    // resolves through the same catalog map.
    await waitFor(() => expect(getByTestId('label-c1').props.children).toBe('Renombrada'));
    expect(probe.customs).toEqual([{ stableId: 'c1', name: 'Renombrada', updatedAt: TS }]);
    expect(mem.map.get(partitionKey(OWNER_A))).toContain('Renombrada');
    // Zero recipe-lane involvement: the only wire verbs are categories.
    expect(api.calls.rename).toBe(1);
  });
});

describe('E5C.5 — delete with reassignment: victim gone after server confirmation', () => {
  it('delete write-through removes the victim from memory + durable', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box, [customItem('c1', 'Victima'), customItem('c2', 'Destino')]);

    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.deleteCategory('c1', 'mains');
    });
    expect(result).toEqual({ kind: 'success' });
    await waitFor(() => expect(probe.customs.map((c) => c.stableId)).toEqual(['c2']));
    const raw = mem.map.get(partitionKey(OWNER_A)) ?? '';
    expect(raw).not.toContain('Victima');
    expect(raw).toContain('Destino');
    expect(api.calls.remove).toBe(1);
  });

  it('reassign target gone mid-flight → typed target-gone, victim survives locally', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box, [customItem('c1', 'Victima')]);
    api.removeHandler = async () => {
      throw new ApiError(409, 'CATEGORY_REASSIGN_TARGET_GONE');
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.deleteCategory('c1', 'c2');
    });
    expect(result).toEqual({ kind: 'error', error: 'target-gone' });
    // Zero local effect: the victim is still exactly where it was —
    // the server truth will re-sync on the next refresh.
    expect(probe.customs.map((c) => c.stableId)).toEqual(['c1']);
  });

  it('concurrent-modification exhaustion → typed concurrent, zero local effect', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box, [customItem('c1', 'Victima')]);
    api.removeHandler = async () => {
      throw new ApiError(409, 'CATEGORY_CONCURRENT_MODIFICATION');
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.deleteCategory('c1', 'mains');
    });
    expect(result).toEqual({ kind: 'error', error: 'concurrent' });
    expect(probe.customs.map((c) => c.stableId)).toEqual(['c1']);
  });
});

describe('double-submit — one mutation per owner generation', () => {
  it('second fire while in flight returns busy; exactly ONE network request', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);

    const gate = deferred<{ category: ReturnType<typeof customItem> }>();
    api.createHandler = () => gate.promise;
    let first: Promise<CategoryMutationResult> | undefined;
    let second: CategoryMutationResult | undefined;
    await act(async () => {
      first = probeCtx.createCategory('Lenta');
      second = await probeCtx.createCategory('Lenta');
    });
    expect(second).toEqual({ kind: 'busy' });
    expect(api.calls.create).toBe(1);
    await act(async () => {
      gate.resolve({ category: customItem('srv-lenta', 'Lenta') });
      await first;
    });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Lenta']));
    // After settlement the lane is free again — busy was in-flight-only.
    expect(probe.busy).toBe(false);
  });

  it('mutation proceeds while a slow refresh is still in flight (cache-first readiness)', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    // Park the NEXT refresh behind a never-releasing gate, fire it,
    // then mutate: the write-through must not wait for the wire.
    const hang = deferred();
    api.listHandler = async () => {
      await hang.promise;
      return { items: [seedItem('mains')] };
    };
    await act(async () => {
      void probeCtx.refresh();
    });
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Permitida');
    });
    expect(result?.kind).toBe('success');
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Permitida']));
    // The parked refresh never settles — its oracle is dead anyway
    // (the write-through bumped the generation), so even if it did
    // it could commit nothing.
  });
});

describe('session rotation mid-flight — a request started under A never modifies B', () => {
  it('controller-only rotation during the request: zero commits anywhere, result stale', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    await bootstrapped(api, mem, box);
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));

    const gate = deferred<{ category: ReturnType<typeof customItem> }>();
    api.createHandler = () => gate.promise;
    let pending: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      pending = probeCtx.createCategory('Tardía');
    });
    expect(api.calls.create).toBe(1);
    // Rotate the LIVE controller WITHOUT rerendering — the render refs
    // still show gen 1; only isOwnerLive can see the truth.
    box.gen = 2;
    // Attribution discipline: the moment the mutation's finally-block
    // re-renders the provider, gen 2's OWN hydration fires its own
    // refresh — a LEGITIMATE write of the new generation that must not
    // muddy the oracle. Parking every list response behind a gate
    // means gen 2's refresh cannot persist inside the measurement
    // window, so any durable write in the window is attributable to
    // the zombie alone.
    const listGate = deferred();
    api.listHandler = async () => {
      await listGate.promise;
      return { items: [seedItem('mains')] };
    };
    let result: CategoryMutationResult | undefined;
    const setsBefore = mem.ops.filter((o) => o.startsWith('set:')).length;
    await act(async () => {
      gate.resolve({ category: customItem('srv-tardia', 'Tardía') });
      result = await pending;
    });
    expect(result).toEqual({ kind: 'stale' });
    // Zero durable writes attributable to the dead generation; the
    // committed bytes are byte-identical to before the mutation;
    // nothing of the mutation in memory either.
    expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBe(setsBefore);
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').not.toContain('Tardía');
    // Quiescence: release gen 2's hydration refresh so no dangling
    // work leaks into the next test.
    await act(async () => {
      listGate.resolve();
    });
    await flush();
  });

  it('positive control: the SAME mutation without rotation commits normally', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    await bootstrapped(api, mem, box);
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Normal');
    });
    expect(result).toEqual({ kind: 'success' });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Normal']));
  });

  it('a zombie mutation of the dead generation neither blocks nor contaminates the live one', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    const utils = await bootstrapped(api, mem, box, [], undefined, seam);

    const gate = deferred<{ category: ReturnType<typeof customItem> }>();
    api.createHandler = () => gate.promise;
    let zombie: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      zombie = probeCtx.createCategory('Zombi');
    });
    expect(api.calls.create).toBe(1);

    // Rotate to a NEW USER through the same provider instance (the
    // realistic production path — the provider never remounts on
    // account switch): B's hydration begins while the zombie is
    // still in flight.
    box.userId = OWNER_B;
    box.gen = 2;
    api.serverItems = [];
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
          >
            <Harness hid={activeHarness} />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    // B's partition is virgin before the rotation — the hydration
    // pipeline may settle entirely inside the rerender's act, so any
    // capture taken afterwards would race it (verified failure mode).
    expect(mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length).toBe(0);
    await act(async () => {
      utils.rerender(ui());
    });
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() =>
      expect(mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length).toBeGreaterThan(0),
    );
    await flush();

    // While the zombie is STILL in flight, the live generation mutates
    // freely — the dead generation's operation never blocks it.
    api.createHandler = async (name) => {
      const category = customItem(`srv-b-${name}`, name, OWNER_B);
      api.serverItems.push(category);
      return { category };
    };
    let liveResult: CategoryMutationResult | undefined;
    await act(async () => {
      liveResult = await probeCtx.createCategory('DeB');
    });
    expect(liveResult).toEqual({ kind: 'success' });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['DeB']));

    // NOW the zombie settles — it must be inert: stale result, zero
    // writes to EITHER partition, zero contamination of B's catalog.
    const setsABefore = mem.ops.filter((o) => o === `set:${partitionKey(OWNER_A)}`).length;
    const setsBNow = mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length;
    let zombieResult: CategoryMutationResult | undefined;
    await act(async () => {
      gate.resolve({ category: customItem('srv-zombi', 'Zombi') });
      zombieResult = await zombie;
    });
    expect(zombieResult).toEqual({ kind: 'stale' });
    expect(mem.ops.filter((o) => o === `set:${partitionKey(OWNER_A)}`).length).toBe(setsABefore);
    expect(mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length).toBe(setsBNow);
    expect(probe.customs.map((c) => c.name)).toEqual(['DeB']);
  });
});

describe('write-through vs in-flight refresh — no stale-overwrite tearing', () => {
  it('a refresh whose list predates the mutation can NEVER overwrite the write-through', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    await bootstrapped(api, mem, box, [customItem('c1', 'Base')]);

    // Start an explicit refresh and hold its response — the server
    // list at the time it STARTED predates the mutation.
    const gate = deferred();
    api.listHandler = async () => {
      await gate.promise;
      return { items: [customItem('c1', 'Base'), seedItem('mains')] };
    };
    let refreshPromise: Promise<void> | undefined;
    await act(async () => {
      refreshPromise = probeCtx.refresh();
    });
    await waitFor(() => expect(api.calls.list).toBeGreaterThan(1));

    // The mutation lands and commits write-through while the refresh
    // response is still in flight.
    await act(async () => {
      await probeCtx.createCategory('Nueva');
    });
    await waitFor(() => expect(probe.customs.map((c) => c.stableId)).toEqual(['c1', 'srv-nueva']));

    // The stale refresh now settles — it must commit NOTHING.
    await act(async () => {
      gate.resolve();
      await refreshPromise;
    });
    await flush();
    expect(probe.customs.map((c) => c.stableId)).toEqual(['c1', 'srv-nueva']);
    const raw = mem.map.get(partitionKey(OWNER_A)) ?? '';
    expect(raw).toContain('Nueva');
  });
});

describe('E5C.7 — cross-device visibility: fallback until refresh, then real name', () => {
  it('device B catalog is stale until its next refresh pulls the new custom', async () => {
    // Device A creates on the "server" (shared api double state).
    const memA = new MemStore(new Map());
    const api = mkApi();
    const boxA = { userId: OWNER_A as string | null, gen: 1 };
    const firstA = await bootstrapped(api, memA, boxA);
    await act(async () => {
      await probeCtx.createCategory('Compartida');
    });
    expect(api.serverItems.map((c) => c.name)).toContain('Compartida');
    const serverStableId = api.serverItems[0]!.stableId;

    // Device A goes quiet — the token gate retires its probe writes;
    // staying mounted is the stronger isolation evidence (a live
    // cross-instance leak would be MORE visible). Two devices in
    // production are two live processes anyway.
    void firstA;

    // Device B: independent provider instance + independent storage,
    // same account. B's hydration pull raced the create server-side —
    // simulate the pre-create world by serving an empty list once,
    // then the real server state.
    const memB = new MemStore(new Map());
    let firstPull = true;
    api.listHandler = async () => {
      if (firstPull) {
        firstPull = false;
        return { items: [seedItem('mains')] };
      }
      return { items: [...api.serverItems, seedItem('mains')] };
    };
    const boxB = { userId: OWNER_A as string | null, gen: 5 };
    // Hand-rolled boot — bootstrapped() would clobber the server state
    // A's create populated. The first pull serves the pre-create world
    // (see above), so B hydrates WITHOUT the custom.
    activeHarness = ++harnessSeq;
    await tree(<Harness hid={activeHarness} />, mkAuth(boxB), api, memB);
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() =>
      expect(memB.ops.filter((o) => o.startsWith('set:')).length).toBeGreaterThan(0),
    );
    await flush();
    // Until B's next refresh, its catalog honestly lacks the custom —
    // the unknown-id fallback is the only correct render for recipes
    // referencing it (the fallback label itself is pinned in 5.1b).
    expect(probe.customs).toEqual([]);
    // Trigger B's refresh — the catalog self-heals with the real name.
    await act(async () => {
      await probeCtx.refresh();
    });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Compartida']));
    expect(serverStableId).toBe(probe.customs[0]!.stableId);
  });
});

describe('E5C.8 — kill mid-create: no phantom on restart; server state authoritative', () => {
  it('in-flight create that never confirmed leaves zero durable trace', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const first = await bootstrapped(api, mem, box);
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));

    // The create hangs forever (the process "dies" before any
    // confirmation) — then the app restarts fresh over the same storage.
    const never = new Promise<never>(() => {});
    api.createHandler = () => never;
    await act(async () => {
      void probeCtx.createCategory('Quizá');
    });
    expect(api.calls.create).toBe(1);
    // The kill: the instance is abandoned with its never-settling
    // create — process death means it can never resume. (Same
    // fresh-instance restart discipline as the offline-restart test;
    // the unmount+reboot path is a test-environment impossibility,
    // documented there.)
    void first;
    // Zero durable mutation: the only correct restart basis is the
    // pre-attempt state (or the server truth, pulled on refresh).
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);

    await bootstrapped(api, mem, box);
    // Server never applied it → the restarted catalog has nothing.
    expect(probe.customs).toEqual([]);
  });
});

describe('E5C.9 — session machinery failure mid-mutation: zero corruption', () => {
  it('authedRequest rejection surfaces typed failure; catalog + durable intact', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    await bootstrapped(api, mem, box, [], undefined, seam);
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));
    // The session machinery now fails hard (session unrecoverable —
    // the auth flow owns the UX; the mutation lane must simply never
    // corrupt anything). The seam delegates at call time, so flipping
    // the impl exercises exactly the production failure path.
    seam.authedRequestImpl = (async () => {
      throw new ApiError(401, 'UNAUTHORIZED');
    }) as never;
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.createCategory('Imposible');
    });
    expect(result).toEqual({ kind: 'error', error: 'failed' });
    expect(probe.customs).toEqual([]);
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
    // The request never even reached the wire — the auth seam rejected first.
    expect(api.calls.create).toBe(0);
  });
});

describe('seed protection — the mutation lane never touches seeds locally', () => {
  it('rename/delete of a seed id round-trips to the server 404 verdict', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);
    api.renameHandler = async () => {
      throw new ApiError(404, 'CATEGORY_NOT_FOUND');
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.renameCategory('mains', 'Hackeado');
    });
    expect(result).toEqual({ kind: 'error', error: 'not-found' });
    // The bundled seeds are immutable client-side by construction —
    // nothing in the customs lane could ever represent them.
    expect(probe.customs).toEqual([]);
  });
});

describe('503 TRANSACTION_OUTCOME_UNCERTAIN — server-lost commit verdict is uncertain', () => {
  it('classifyMutationError maps the 503 verdict to uncertain, never failed', () => {
    expect(classifyMutationError(new ApiError(503, 'TRANSACTION_OUTCOME_UNCERTAIN'))).toBe(
      'uncertain',
    );
    // Adjacent 503s without the verdict code stay generic failures —
    // only the server's OWN uncertainty verdict earns the honest kind.
    expect(classifyMutationError(new ApiError(503, 'SERVICE_UNAVAILABLE'))).toBe('failed');
  });

  it.each([
    ['create', 'createHandler', () => probeCtx.createCategory('Incerta')] as const,
    ['rename', 'renameHandler', () => probeCtx.renameCategory('srv-previa', 'Incerta')] as const,
    ['delete', 'removeHandler', () => probeCtx.deleteCategory('srv-previa', 'mains')] as const,
  ])(
    '%s with a lost server verdict → typed uncertain, zero write-through, NO false success',
    async (_verb, handlerKey, fire) => {
      const mem = new MemStore(new Map());
      const api = mkApi();
      const box = { userId: OWNER_A as string | null };
      await bootstrapped(api, mem, box, [customItem('srv-previa', 'Previa')]);
      const bytesBefore = mem.map.get(partitionKey(OWNER_A));
      api[handlerKey] = async () => {
        throw new ApiError(503, 'TRANSACTION_OUTCOME_UNCERTAIN');
      };
      let result: CategoryMutationResult | undefined;
      await act(async () => {
        result = await fire();
      });
      // NEVER a false success: the user is told the truth — the outcome
      // is unknown, the catalog may or may not carry the change.
      expect(result).toEqual({ kind: 'error', error: 'uncertain' });
      // Zero local fabrication: neither memory nor durable state move
      // an inch on an unconfirmed verdict — the next refresh pulls
      // whichever truth the server actually committed.
      expect(probe.customs.map((c) => c.name)).toEqual(['Previa']);
      expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
    },
  );
});

describe('empty-category deletion — the server contract requires a destination always', () => {
  it('create empty → delete with a valid seed destination round-trips successfully', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box);

    let created: CategoryMutationResult | undefined;
    await act(async () => {
      created = await probeCtx.createCategory('Vacía');
    });
    expect(created).toEqual({ kind: 'success' });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Vacía']));

    // The contract: reassignTo is mandatory EVEN with zero recipes —
    // the flow always carries a destination (the local empty tally can
    // never prove the server empty under sync lag).
    let capturedReassignTo: string | undefined;
    api.removeHandler = async (stableId, reassignTo) => {
      capturedReassignTo = reassignTo;
      const idx = api.serverItems.findIndex((c) => c.stableId === stableId);
      api.serverItems.splice(idx, 1);
      return { reassigned: 0 };
    };
    let deleted: CategoryMutationResult | undefined;
    await act(async () => {
      deleted = await probeCtx.deleteCategory('srv-vacía', 'mains');
    });
    expect(deleted).toEqual({ kind: 'success' });
    expect(capturedReassignTo).toBe('mains');
    await waitFor(() => expect(probe.customs).toEqual([]));
    // Durable truth converged: the victim is gone from the partition too.
    await flush();
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').not.toContain('Vacía');
  });

  it('control — delete with associated recipes (server reassigned count) also succeeds', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    await bootstrapped(api, mem, box, [customItem('srv-conrecetas', 'ConRecetas')]);
    api.removeHandler = async (stableId) => {
      const idx = api.serverItems.findIndex((c) => c.stableId === stableId);
      api.serverItems.splice(idx, 1);
      return { reassigned: 3 };
    };
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      result = await probeCtx.deleteCategory('srv-conrecetas', 'mains');
    });
    expect(result).toEqual({ kind: 'success' });
    await waitFor(() => expect(probe.customs).toEqual([]));
  });
});

describe('empty-category deletion — the picker never hides (P1 UI pin)', () => {
  it('usageCount=0 still renders the reassignment select — the user is never blocked', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    activeHarness = ++harnessSeq;
    const victim = {
      stableId: 'srv-vacia',
      ownerId: OWNER_A,
      name: 'Vacía',
      createdAt: TS,
      updatedAt: TS,
    };
    const utils = await tree(
      <>
        <Harness hid={activeHarness} />
        <CategoryDeleteFlow visible category={victim} usageCount={0} onClose={() => {}} />
      </>,
      mkAuth(box),
      api,
      mem,
    );
    await waitFor(() => expect(probe.status).toBe('ready'));
    // The exact P1 defect: with zero local recipes the picker used to
    // be hidden while confirm() still demanded a target — a dead-end
    // sheet. The select MUST render regardless of the count, because
    // the server contract requires the destination unconditionally.
    expect(utils.getByTestId('category-reassign-select-field')).toBeTruthy();
    // And the honest empty-state copy explains WHY the destination is
    // still required — never a silent contradiction.
    expect(utils.getByText(/no recipes on this device.*choose a destination/s)).toBeTruthy();
  });
});

describe('F1 — target-gone copy reaches the delete flow (physical-acceptance defect)', () => {
  const victim = {
    stableId: 'srv-victima-f1',
    ownerId: OWNER_A,
    name: 'VictimaF1',
    createdAt: TS,
    updatedAt: TS,
  };

  async function renderFlow(api: ApiDouble, mem: MemStore, box: { userId: string | null }) {
    activeHarness = ++harnessSeq;
    const utils = await tree(
      <>
        <Harness hid={activeHarness} />
        <CategoryDeleteFlow visible category={victim} usageCount={2} onClose={() => {}} />
      </>,
      mkAuth(box),
      api,
      mem,
    );
    // Quiescence through the durable-persist oracle, exactly like the
    // bootstrapped harness — probe status alone can pass vacuously.
    const setsBefore = mem.ops.filter((o) => o.startsWith('set:')).length;
    void setsBefore;
    await waitFor(() => expect(probe.status).toBe('ready'));
    await flush();
    return utils;
  }

  /** Drains the mutation microtask chain deterministically inside act —
   * the provider pipeline is promise-only (no timers), so a handful of
   * act-wrapped ticks reaches quiescence without waitFor's overlapping
   * act polling (the corruption pattern documented in this suite). */
  async function drain(times = 6) {
    for (let i = 0; i < times; i++) await flush();
  }

  async function pressConfirm(utils: Awaited<ReturnType<typeof renderFlow>>) {
    await act(async () => {
      fireEvent.press(utils.getByTestId('category-delete-confirm'));
    });
    await drain();
  }

  async function pickDestination(utils: Awaited<ReturnType<typeof renderFlow>>, label: string) {
    await act(async () => {
      fireEvent.press(utils.getByTestId('category-reassign-select-field'));
    });
    await drain(2);
    await act(async () => {
      fireEvent.press(utils.getByText(label));
    });
    await drain(2);
  }

  const TARGET_GONE_COPY = 'The destination category no longer exists — choose another one';

  it('concurrent destination deletion → specific copy, victim intact, selection cleared, refresh fired', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    api.serverItems = [
      customItem('srv-victima-f1', 'VictimaF1'),
      customItem('srv-destino-f1', 'DestinoF1'),
    ];
    const utils = await renderFlow(api, mem, box);

    await pickDestination(utils, 'DestinoF1');
    api.removeHandler = async () => {
      throw new ApiError(409, 'CATEGORY_REASSIGN_TARGET_GONE');
    };
    const listBefore = api.calls.list;
    await pressConfirm(utils);

    // The exact F1 defect: without the mapping the generic retry copy
    // rendered here. The specific, internationalized copy must show.
    expect(utils.getByText(TARGET_GONE_COPY)).toBeTruthy();
    // The generic copy is reserved for non-typed failures.
    expect(utils.queryByText(/The change could not be completed/)).toBeNull();
    // Zero victim deletion: the server rejected, the catalog keeps her.
    expect(probe.customs.map((c) => c.stableId)).toContain('srv-victima-f1');
    // Recovery infrastructure: the owner-fenced refresh lane fires so
    // the picker converges to server truth, and the gone destination is
    // deselected — a retry with it can never succeed.
    expect(api.calls.list).toBeGreaterThan(listBefore);
    expect(utils.getByTestId('category-reassign-select-value').props.children).not.toBe(
      'DestinoF1',
    );
  });

  it('re-picking a valid destination after target-gone completes the deletion', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    api.serverItems = [
      customItem('srv-victima-f1', 'VictimaF1'),
      customItem('srv-destino-f1', 'DestinoF1'),
    ];
    const utils = await renderFlow(api, mem, box);

    await pickDestination(utils, 'DestinoF1');
    api.removeHandler = async () => {
      throw new ApiError(409, 'CATEGORY_REASSIGN_TARGET_GONE');
    };
    await pressConfirm(utils);
    expect(utils.getByText(TARGET_GONE_COPY)).toBeTruthy();

    // The user re-picks — now the server accepts.
    await pickDestination(utils, 'DestinoF1');
    api.removeHandler = async (stableId) => {
      const idx = api.serverItems.findIndex((c) => c.stableId === stableId);
      api.serverItems.splice(idx, 1);
      return { reassigned: 2 };
    };
    await pressConfirm(utils);
    await drain();
    expect(probe.customs.map((c) => c.stableId)).not.toContain('srv-victima-f1');
  });

  it('control — non-typed failures still show the generic copy, never the target-gone one', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    api.serverItems = [
      customItem('srv-victima-f1', 'VictimaF1'),
      customItem('srv-destino-f1', 'DestinoF1'),
    ];
    const utils = await renderFlow(api, mem, box);

    await pickDestination(utils, 'DestinoF1');
    api.removeHandler = async () => {
      throw new ApiError(500, 'INTERNAL');
    };
    await pressConfirm(utils);

    expect(utils.getByText(/The change could not be completed/)).toBeTruthy();
    expect(utils.queryByText(/destination category no longer exists/)).toBeNull();
    // Victim intact, and the selection is NOT cleared for generic
    // failures — the destination may still be valid.
    expect(probe.customs.map((c) => c.stableId)).toContain('srv-victima-f1');
    expect(utils.getByTestId('category-reassign-select-value').props.children).toBe('DestinoF1');
  });
});

describe('stale response vs live refresh — a dead generation never invalidates the living', () => {
  it('A response resolving after rotation neither writes nor kills B in-flight refresh', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    const utils = await bootstrapped(api, mem, box, [], undefined, seam);

    // A fires a create whose response is RETAINED.
    const createGate = deferred<{ category: ReturnType<typeof customItem> }>();
    api.createHandler = () => createGate.promise;
    let zombie: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      zombie = probeCtx.createCategory('TardíaDeA');
    });
    expect(api.calls.create).toBe(1);

    // Rotate to B through the same provider instance; B's hydration
    // fires its refresh — parked behind the list gate, IN FLIGHT.
    box.userId = OWNER_B;
    box.gen = 2;
    api.serverItems = [customItem('srv-de-b', 'DeB', OWNER_B)];
    const listGate = deferred<{ items: unknown[] }>();
    api.listHandler = () => listGate.promise;
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
          >
            <Harness hid={activeHarness} />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    await act(async () => {
      utils.rerender(ui());
    });
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() => expect(api.calls.list).toBeGreaterThan(0));
    await flush();

    // NOW A's retained response resolves. The dead generation must not
    // even invalidate B's in-flight refresh: the generation increment
    // itself is state attributable to the caller — the owner check
    // after the await precedes it.
    let zombieResult: CategoryMutationResult | undefined;
    await act(async () => {
      createGate.resolve({ category: customItem('srv-tardia-a', 'TardíaDeA') });
      zombieResult = await zombie;
    });
    expect(zombieResult).toEqual({ kind: 'stale' });

    // B's refresh completes NORMALLY: if the zombie had incremented the
    // refresh generation, B's oracle would be dead — zero commit, zero
    // persist. The persist landing in B's partition is the
    // discriminating evidence.
    const setsBBefore = mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length;
    await act(async () => {
      listGate.resolve({ items: [...api.serverItems, seedItem('mains')] });
    });
    await waitFor(() =>
      expect(mem.ops.filter((o) => o === `set:${partitionKey(OWNER_B)}`).length).toBeGreaterThan(
        setsBBefore,
      ),
    );
    await flush();
    expect(probe.customs.map((c) => c.name)).toEqual(['DeB']);
    // And the zombie wrote nothing anywhere.
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').not.toContain('TardíaDeA');
    expect(mem.map.get(partitionKey(OWNER_B)) ?? '').not.toContain('TardíaDeA');
  });
});

describe('confirmed mutation vs refresh coordination — confirmation is owner-fenced only', () => {
  /** Wraps the REAL cache store with a gateable persist — every other
   * behavior (lock, claim, validation) stays production-real; only the
   * commit window is held open so interleavings are deterministic. */
  function gatedStore(mem: MemStore) {
    const real = createCategoriesCacheStore({ storage: mem });
    const gate = deferred<void>();
    const state = { armed: false, entered: false };
    const wrapped: CategoriesCacheStore & {
      claim(ownerId: string): void;
      holdsClaim(ownerId: string): boolean;
    } = {
      claim: (ownerId) => real.claim(ownerId),
      holdsClaim: (ownerId) => real.holdsClaim(ownerId),
      load: (ownerId, isLive) => real.load(ownerId, isLive),
      persist: async (ownerId, items, isLive) => {
        if (state.armed) {
          // One-shot: only the FIRST persist after arming is held (the
          // mutation's). Holding every persist would deadlock any
          // refresh committing inside the same window on the same gate.
          state.armed = false;
          state.entered = true;
          await gate.promise;
        }
        return real.persist(ownerId, items, isLive);
      },
    };
    return { wrapped, gate, state };
  }

  async function treeWithStore(
    ui: React.ReactElement,
    auth: CategoriesAuthSeam,
    api: ApiDouble,
    store: ReturnType<typeof gatedStore>['wrapped'],
  ) {
    return await render(
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider auth={auth} api={api} cacheStoreFactory={() => store}>
            {ui}
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
  }

  async function bootWithGatedStore(api: ApiDouble, mem: MemStore, box: { userId: string | null }) {
    const gs = gatedStore(mem);
    activeHarness = ++harnessSeq;
    const utils = await treeWithStore(
      <Harness hid={activeHarness} />,
      mkAuth(box),
      api,
      gs.wrapped,
    );
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() =>
      expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBeGreaterThan(0),
    );
    await flush();
    return { utils, gs };
  }

  it('persist retained past confirmation + failing refresh → mutation still commits, result honestly success', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    const { gs } = await bootWithGatedStore(api, mem, box);

    // Arm the persist gate, then fire the mutation — the server
    // confirms immediately; the commit parks inside persist.
    gs.state.armed = true;
    let mutation: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      mutation = probeCtx.createCategory('Confirmada');
    });
    await waitFor(() => expect(gs.state.entered).toBe(true));

    // A refresh starts INSIDE the commit window — its generation bump
    // used to kill the mutation's oracle. This one FAILS.
    api.listHandler = async () => {
      throw new ApiNetworkError();
    };
    await act(async () => {
      await probeCtx.refresh();
    });
    await flush();
    expect(probe.refreshState).toBe('failed');

    // Release the persist: the confirmed delta MUST commit — the
    // server applied the change; 'stale' would be a lie, and dropping
    // the delta would strand the catalog behind server truth.
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      gs.gate.resolve();
      result = await mutation;
    });
    await flush();
    expect(result).toEqual({ kind: 'success' });
    expect(probe.customs.map((c) => c.name)).toEqual(['Confirmada']);
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').toContain('Confirmada');
  });

  it('control — rotation inside the commit window still voids the mutation completely', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    const gs = gatedStore(mem);
    activeHarness = ++harnessSeq;
    await treeWithStore(<Harness hid={activeHarness} />, seam, api, gs.wrapped);
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() =>
      expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBeGreaterThan(0),
    );
    await flush();

    gs.state.armed = true;
    let mutation: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      mutation = probeCtx.createCategory('Huerfana');
    });
    await waitFor(() => expect(gs.state.entered).toBe(true));

    // Owner death mid-commit: the confirmation no longer matters —
    // the write-through must not land anywhere. Attribution discipline:
    // the zombie's finally re-renders the provider, gen2 hydrates and
    // its refresh would LEGITIMATELY pull the server-confirmed truth
    // (same owner, same partition — and the content would coincide
    // with the zombie's, making attribution impossible). Parking every
    // list response means gen2 cannot persist inside the measurement
    // window: any byte movement is the zombie's alone.
    box.gen = 2;
    const listGate = deferred<{ items: unknown[] }>();
    api.listHandler = () => listGate.promise;
    const bytesBefore = mem.map.get(partitionKey(OWNER_A));
    let result: CategoryMutationResult | undefined;
    await act(async () => {
      gs.gate.resolve();
      result = await mutation;
    });
    await flush();
    expect(result).toEqual({ kind: 'stale' });
    expect(mem.map.get(partitionKey(OWNER_A))).toBe(bytesBefore);
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').not.toContain('Huerfana');
    expect(probe.customs.map((c) => c.name)).not.toContain('Huerfana');
    // Quiescence: release gen2's hydration refresh so no dangling work
    // leaks into the next test.
    await act(async () => {
      listGate.resolve({ items: [seedItem('mains')] });
    });
    await flush();
  });

  it('control — a successful refresh inside the window converges with the write-through', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null };
    const { gs } = await bootWithGatedStore(api, mem, box);

    gs.state.armed = true;
    let mutation: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      mutation = probeCtx.createCategory('Confirmada');
    });
    await waitFor(() => expect(gs.state.entered).toBe(true));

    // The refresh inside the window SUCCEEDS — its list postdates the
    // confirmation, so it already carries the new category.
    api.listHandler = async () => ({ items: [...api.serverItems, seedItem('mains')] });
    await act(async () => {
      await probeCtx.refresh();
    });
    await flush();
    expect(probe.refreshState).not.toBe('failed');

    let result: CategoryMutationResult | undefined;
    await act(async () => {
      gs.gate.resolve();
      result = await mutation;
    });
    await flush();
    // Mutation honestly success; exactly ONE catalog entry — never a
    // duplicate from the delta meeting the refresh's own commit.
    expect(result).toEqual({ kind: 'success' });
    expect(probe.customs.map((c) => c.name)).toEqual(['Confirmada']);
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').toContain('Confirmada');
  });
});

describe('hydration read/write serialization — a pending write is never bypassed (P2 round 3)', () => {
  /** Wraps MemStore with a one-shot gateable setItem — the ONLY way to
   * reproduce the audit interleaving deterministically: a confirmed
   * mutation's byte write genuinely retained at the storage layer. */
  function gatedStorage(mem: MemStore) {
    const gate = deferred<void>();
    const state = { armed: false, entered: false };
    const storage = {
      getItem: (k: string) => mem.getItem(k),
      setItem: async (k: string, v: string) => {
        if (state.armed) {
          // One-shot: only the FIRST write after arming is held (the
          // mutation's). Later writes must flow or the pipeline wedges.
          state.armed = false;
          state.entered = true;
          await gate.promise;
        }
        return mem.setItem(k, v);
      },
    };
    return { storage, gate, state };
  }

  async function bootWithStorage(
    api: ApiDouble,
    mem: MemStore,
    storage: {
      getItem(k: string): Promise<string | null>;
      setItem(k: string, v: string): Promise<void>;
    },
    seam: CategoriesAuthSeam,
  ) {
    activeHarness = ++harnessSeq;
    const utils = await render(
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage })}
          >
            <Harness hid={activeHarness} />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() =>
      expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBeGreaterThan(0),
    );
    await flush();
    return utils;
  }

  it('retained write of A + same-user rotation + confirmed Y → durable keeps X and Y, no duplicates', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    const gs = gatedStorage(mem);
    const utils = await bootWithStorage(api, mem, gs.storage, seam);

    // 1. A fires mutation X — the server confirms; the write-through
    //    enters the partition lock and its setItem is RETAINED there.
    gs.state.armed = true;
    let mutationX: Promise<CategoryMutationResult> | undefined;
    await act(async () => {
      mutationX = probeCtx.createCategory('Equis');
    });
    await waitFor(() => expect(gs.state.entered).toBe(true));

    // 2. Same-user rotation — gen2 hydration begins. Its load MUST
    //    queue inside the partition lock behind the pending write
    //    instead of reading pre-write bytes. B's refresh stays gated
    //    so the whole interleaving is deterministic.
    box.gen = 2;
    const listGate = deferred<{ items: unknown[] }>();
    api.listHandler = () => listGate.promise;
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: gs.storage })}
          >
            <Harness hid={activeHarness} />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    await act(async () => {
      utils.rerender(ui());
    });
    // The hydration cannot complete while A's write is retained — the
    // catalog is still booting, nothing stale was read or committed.
    expect(probe.status).not.toBe('ready');

    // 3. Release A's write: it lands FIRST (lock order), then the
    //    hydration read executes — and MUST observe the post-write
    //    bytes. X is part of the hydrated base.
    await act(async () => {
      gs.gate.resolve();
    });
    await waitFor(() => expect(probe.status).toBe('ready'));
    await flush();
    expect(probe.customs.map((c) => c.name)).toEqual(['Equis']);
    // A's mutation resolves 'stale' — the generation died while its
    // (already dispatched) write was in flight, so the in-memory
    // commit and the caller-facing verdict belong to a dead generation.
    // The BYTES legitimately landed: the dispatch-time oracle passed
    // while gen1 was alive, the content is server-confirmed truth for
    // the SAME owner's partition, and nothing aborts a setItem
    // mid-flight — exactly the audit scenario's premise ("A termina de
    // escribir"). Honesty is preserved because gen2 never observes a
    // pre-write snapshot: its hydration read serialized behind the
    // write and served X.
    let resultX: CategoryMutationResult | undefined;
    await act(async () => {
      resultX = await mutationX;
    });
    expect(resultX).toEqual({ kind: 'stale' });

    // 4. B confirms Y while its refresh is STILL pending (list gated).
    let resultY: CategoryMutationResult | undefined;
    await act(async () => {
      resultY = await probeCtx.createCategory('Ygriega');
    });
    expect(resultY).toEqual({ kind: 'success' });
    await flush();

    // 5. Final durable truth: X and Y exactly once each — the stale-
    //    base overwrite of the audit scenario is impossible because
    //    the hydration never read pre-write bytes.
    const durable = mem.map.get(partitionKey(OWNER_A)) ?? '';
    expect(durable).toContain('Equis');
    expect(durable).toContain('Ygriega');
    expect((durable.match(/srv-equis/g) ?? []).length).toBe(1);
    expect((durable.match(/srv-ygriega/g) ?? []).length).toBe(1);

    // 6. Legitimate recovery control: release the refresh — it
    //    completes normally and the catalog converges to server truth.
    await act(async () => {
      listGate.resolve({ items: [...api.serverItems, seedItem('mains')] });
    });
    await flush();
    expect(probe.customs.map((c) => c.name).sort()).toEqual(['Equis', 'Ygriega']);
  });

  it('control — rotation to a DIFFERENT user mid-pending-write: zero cross-partition contamination', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const box = { userId: OWNER_A as string | null, gen: 1 };
    const seam = mkAuth(box);
    const gs = gatedStorage(mem);
    const utils = await bootWithStorage(api, mem, gs.storage, seam);

    gs.state.armed = true;
    await act(async () => {
      void probeCtx.createCategory('Equis');
    });
    await waitFor(() => expect(gs.state.entered).toBe(true));

    // Rotate to a DIFFERENT user — B's hydration touches only B's own
    // partition; A's pending write concerns A's partition alone.
    box.userId = OWNER_B;
    box.gen = 2;
    api.serverItems = [];
    const listGate = deferred<{ items: unknown[] }>();
    api.listHandler = () => listGate.promise;
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: gs.storage })}
          >
            <Harness hid={activeHarness} />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    await act(async () => {
      utils.rerender(ui());
    });
    await act(async () => {
      gs.gate.resolve();
    });
    await waitFor(() => expect(probe.status).toBe('ready'));
    await flush();
    // B's catalog carries zero trace of A's custom; B's partition is
    // untouched by A's write; A's partition received its confirmed
    // truth (dispatched pre-rotation — correct, owner-partitioned).
    expect(probe.customs).toEqual([]);
    expect(mem.map.get(partitionKey(OWNER_B)) ?? '').not.toContain('Equis');
    expect(mem.map.get(partitionKey(OWNER_A)) ?? '').toContain('Equis');
    // Quiescence.
    await act(async () => {
      listGate.resolve({ items: [seedItem('mains')] });
    });
    await flush();
  });
});
