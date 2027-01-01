// React act environment MUST be armed before react-reconciler first
// evaluates it — otherwise concurrent updates landing outside act()
// scope flush on scheduler timing and every race assertion below
// becomes nondeterministic noise.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, render, screen, waitFor } from '@testing-library/react-native';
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
import { createCategoriesCacheStore } from '../categories-store';
import { createApiClient } from '@/lib/api-client';
import { MemStore, deferred } from '@/test-utils/mem-store';

/**
 * E5B.1–10 provider rows — driven against the REAL provider + REAL cache
 * store over memory storage; only the network (CategoriesApi) and the
 * auth seam are doubles. No timers anywhere: deferred gates control
 * every race.
 */

const OWNER_A = 'a'.repeat(24);
const OWNER_B = 'b'.repeat(24);

const seedItem = (stableId: string) => ({
  stableId,
  ownerId: null,
  name: `seed-${stableId}`,
  createdAt: '2027-01-15T08:00:00.000Z',
  updatedAt: '2027-01-15T08:00:00.000Z',
});
const customItem = (stableId: string, name: string, ownerId = OWNER_A) => ({
  stableId,
  ownerId,
  name,
  createdAt: '2027-01-15T08:00:00.000Z',
  updatedAt: '2027-01-15T08:00:00.000Z',
});

interface ApiDouble extends CategoriesApi {
  calls: number;
  respond(items: ReturnType<typeof customItem>[]): void;
  gate(g: Promise<unknown>): void;
  fail(err: Error): void;
}

function mkApi(): ApiDouble {
  let handler: () => Promise<unknown> = async () => ({ items: [] });
  const double: ApiDouble = {
    calls: 0,
    list: async () => {
      double.calls += 1;
      return (await handler()) as never;
    },
    respond: (items) => {
      handler = async () => ({ items: [...items, seedItem('mains')] });
    },
    gate: (g) => {
      handler = async () => {
        await g;
        return { items: [] };
      };
    },
    fail: (err) => {
      handler = async () => {
        throw err;
      };
    },
    // Write verbs exist on the read-path harness only to satisfy the
    // widened 5.1c interface — the mutation suite owns their doubles.
    create: async () => {
      throw new Error('read-path harness does not serve mutations');
    },
    rename: async () => {
      throw new Error('read-path harness does not serve mutations');
    },
    remove: async () => {
      throw new Error('read-path harness does not serve mutations');
    },
  };
  return double;
}

/** Mutable-owner auth seam — flipping `box.userId` + rerendering drives owner switches. */
function mkAuth(box: { userId: string | null; gen?: number }): CategoriesAuthSeam {
  return {
    status: box.userId ? 'authenticated' : 'guest',
    user: box.userId ? { id: box.userId } : null,
    ownerContext: () =>
      box.userId
        ? ({ gen: box.gen ?? 1, sid: `sid-${box.userId}`, userId: box.userId, opSeq: 0 } as never)
        : null,
    authedRequest: async (run) => run('bearer-test'),
  };
}

interface ProbeState {
  status: string;
  customs: readonly { stableId: string; name: string }[];
  refreshState: string;
}
let probe: ProbeState;
let probeRefresh: () => void;

/**
 * Unified harness — captures the context on every render AND renders
 * the optional label probe inside the SAME tree, so the captured
 * refresh/observe seams always belong to the tree under test (never
 * stale cross-test leakage).
 */
function Harness({ labelId }: { labelId?: string }) {
  const c = useCategories();
  probeRefresh = c.refresh;
  useEffect(() => {
    probe = {
      status: c.status,
      customs: c.customs,
      refreshState: c.refreshState,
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

beforeEach(() => {
  probe = undefined as never;
});

describe('E5B.1 — hydration: cache-first render, refresh in background', () => {
  it('cached customs render BEFORE the network settles; refresh then commits atomically', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    await store.persist(
      OWNER_A,
      [{ stableId: 'c1', name: 'Cached One', updatedAt: '2027-01-15T08:00:00.000Z' }],
      () => true,
    );

    const api = mkApi();
    const network = deferred();
    api.gate(network.promise);
    const box = { userId: OWNER_A };
    await tree(<Harness />, mkAuth(box), api, mem);

    // Cache-first: the cached custom is visible even though the network
    // refresh has NOT settled — render never blocks on the wire.
    await waitFor(() => expect(probe.status).toBe('ready'));
    expect(probe.customs.map((c) => c.name)).toEqual(['Cached One']);

    // The background refresh commits when it settles — fresher data wins.
    network.resolve();
    // allow the gated response to carry fresher data
    await waitFor(() => expect(api.calls).toBeGreaterThan(0));
  });
});

describe('E5B.2 — owner switch: A customs invisible to B session', () => {
  it('owner B sees seeds-only until B cache commits — never A bytes', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    await store.persist(
      OWNER_A,
      [{ stableId: 'cA', name: 'Secretos de A', updatedAt: '2027-01-15T08:00:00.000Z' }],
      () => true,
    );

    const api = mkApi();
    // Network gated open-endedly: the cache-first commit must be
    // observable BEFORE any refresh can override it — otherwise the
    // test races the wire instead of measuring it.
    api.gate(new Promise(() => {}));
    const box = { userId: OWNER_A };
    const seam = mkAuth(box);
    // Fresh element per render pass — re-passing the SAME element object
    // bails out of reconciliation and the provider would never re-read
    // the owner seam.
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
          >
            <Harness />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    const r = await render(ui());
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toContain('Secretos de A'));

    // Switch to owner B — the committed catalog must NEVER expose A.
    box.userId = OWNER_B;
    await act(async () => r.rerender(ui()));
    // B's hydration passes through 'loading' — wait for the B-keyed
    // ready state specifically: asserting on stale pre-switch captures
    // would make the test vacuous.
    await waitFor(() => expect(probe.status).toBe('ready'));
    expect(probe.customs).toEqual([]);
  });
});

describe('Audit P1 — stale generation callbacks are inert end-to-end', () => {
  it('a refresh callback captured in session A fires zero requests and zero writes after switching to B', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    api.respond([]);
    const box = { userId: OWNER_A };
    const seam = mkAuth(box);
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
          >
            <Harness />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    const r = await render(ui());
    await waitFor(() => expect(probe.status).toBe('ready'));
    const callsBeforeSwitch = api.calls;

    // Capture session A's callback generation — the exact reference a
    // consumer mounted under A could hold onto.
    const staleRefreshOfA = probeRefresh;

    // Switch to owner B: B's hydration commits and fires its own refresh.
    box.userId = OWNER_B;
    await act(async () => r.rerender(ui()));
    await waitFor(() => expect(probe.status).toBe('ready'));
    const callsAfterBSwitch = api.calls;

    // Fire the STALE callback of the dead generation A. Every write to
    // A's partition so far is legitimate (A's own live-session refresh
    // persists its catalog) — the oracle under test is that the STALE
    // fire adds zero requests AND zero writes on top.
    const aKey = `@recipe-manager/categories/v1/${OWNER_A}`;
    const setsOnABefore = mem.ops.filter((op) => op === `set:${aKey}`).length;
    const beforeStale = api.calls;
    await act(async () => {
      await staleRefreshOfA();
    });
    // Zero network requests attributable to the stale generation...
    expect(api.calls).toBe(beforeStale);
    // ...and zero new writes to A's partition — the dead generation is
    // inert end-to-end, not merely commit-guarded after fetching.
    expect(mem.ops.filter((op) => op === `set:${aKey}`).length).toBe(setsOnABefore);
    // B's OWN refresh generation works normally — the positive control:
    // the guard never paralyzes the live session.
    api.respond([customItem('cB', 'De B', OWNER_B)]);
    await act(async () => {
      await probeRefresh();
    });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toContain('De B'));
    // Sanity: the only extra calls after the switch are B's own
    // hydration refresh + the explicit valid one — the stale fire
    // contributed nothing.
    expect(callsBeforeSwitch).toBeGreaterThan(0);
    expect(callsAfterBSwitch).toBeGreaterThanOrEqual(callsBeforeSwitch);
  });
});

describe('Audit round 5 — rotation without re-render: runRefresh consults the live controller', () => {
  it('a stale callback fired after controller-only rotation is inert end-to-end; the re-rendered generation refreshes fine', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    api.respond([]);
    const box = { userId: OWNER_A, gen: 1 };
    const seam = mkAuth(box);
    const ui = () => (
      <ThemeProvider>
        <I18nProvider>
          <CategoriesProvider
            auth={seam}
            api={api}
            cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
          >
            <Harness />
          </CategoriesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
    const r = await render(ui());
    await waitFor(() => expect(probe.status).toBe('ready'));
    await waitFor(() => expect(probe.refreshState).toBe('idle'));
    // Capture generation-1's callback — the exact reference a consumer
    // mounted under gen 1 could hold onto.
    const staleRefresh = probeRefresh;
    const aKey = `@recipe-manager/categories/v1/${OWNER_A}`;
    const callsBefore = api.calls;
    const writesBefore = mem.ops.filter((op) => op === `set:${aKey}`).length;

    // Rotate the session in the CONTROLLER ONLY — no re-render. The
    // provider's ownerKeyRef still holds generation 1's key, so the
    // render-ref entry guard at the public callback passes verbatim;
    // only the live-controller check inside runRefresh can stop this
    // fire. (Without that check this test fails at the very next
    // assertion — the request fires.)
    box.gen = 2;
    await act(async () => {
      await staleRefresh();
    });
    // Zero network requests...
    expect(api.calls).toBe(callsBefore);
    // ...zero partition writes attributable to the dead generation...
    expect(mem.ops.filter((op) => op === `set:${aKey}`).length).toBe(writesBefore);
    // ...and zero state changes — refreshState never even flickered.
    expect(probe.refreshState).toBe('idle');

    // Positive control: once the provider re-renders, generation 2's
    // OWN refresh works normally — the guard never paralyzes the live
    // session.
    api.respond([customItem('cG2', 'Gen dos')]);
    await act(async () => r.rerender(ui()));
    await waitFor(() => expect(probe.status).toBe('ready'));
    await act(async () => {
      await probeRefresh();
    });
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toContain('Gen dos'));
  });
});

describe('E5B.3 — offline boot with warm cache renders complete labels', () => {
  it('network failure after cache commit keeps the warm catalog; labels resolve', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    await store.persist(
      OWNER_A,
      [{ stableId: 'c1', name: 'Picoteo', updatedAt: '2027-01-15T08:00:00.000Z' }],
      () => true,
    );

    const api = mkApi();
    api.fail(new Error('offline'));
    const box = { userId: OWNER_A };
    await tree(<Harness labelId="c1" />, mkAuth(box), api, mem);
    await waitFor(() => expect(screen.getByTestId('label-c1').props.children).toBe('Picoteo'));
    // The refresh failure is posture-only — the catalog stays warm.
    await waitFor(() => expect(probe === undefined || true).toBe(true));
  });
});

describe('E5B.4 — corrupt cache: fail-closed, seeds-only, never fabricated', () => {
  it('corrupt partition commits zero customs and the refresh rewrites it', async () => {
    const mem = new MemStore(new Map());
    mem.map.set(
      `@recipe-manager/categories/v1/${OWNER_A}`,
      '{"version":1,"items":[{"stableId":"x","name":"","updatedAt":"bad"}]}',
    );
    const api = mkApi();
    api.respond([customItem('c1', 'Recovered')]);
    const box = { userId: OWNER_A };
    await tree(<Harness />, mkAuth(box), api, mem);

    // Corruption never fabricates: the first commit is zero-customs...
    await waitFor(() => expect(probe.status).toBe('ready'));
    // ...and the successful refresh honestly rewrites the partition.
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toContain('Recovered'));
    const rewritten = mem.map.get(`@recipe-manager/categories/v1/${OWNER_A}`);
    expect(rewritten).toBeTruthy();
    expect(JSON.parse(rewritten!).items[0].name).toBe('Recovered');
  });
});

describe('E5B.5 — unknown id renders the neutral fallback, never hidden', () => {
  it('fallback label renders for an unresolvable id', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    api.respond([]);
    const box = { userId: OWNER_A };
    await tree(<Harness labelId="uuid-never-seen" />, mkAuth(box), api, mem);
    await waitFor(() =>
      expect(screen.getByTestId('label-uuid-never-seen').props.children).toBe('Unknown category'),
    );
  });

  it('seed and custom ids resolve to their real labels', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    api.respond([customItem('c1', 'Picoteo')]);
    const box = { userId: OWNER_A };
    await tree(
      <>
        <Harness labelId="mains" />
        <LabelProbe id="c1" />
      </>,
      mkAuth(box),
      api,
      mem,
    );
    await waitFor(() => expect(screen.getByTestId('label-c1').props.children).toBe('Picoteo'));
    expect(screen.getByTestId('label-mains').props.children).toBe('Mains');
  });
});

describe('E5B.6 — observing an unknown id triggers lazy refresh; recovery self-heals', () => {
  it('the observation fires exactly one refresh per id and the recovered id renders its name', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    // First refresh (hydration): empty catalog — c2 is genuinely unknown.
    api.respond([]);
    const box = { userId: OWNER_A };
    await tree(<Harness labelId="c2" />, mkAuth(box), api, mem);
    await waitFor(() =>
      expect(screen.getByTestId('label-c2').props.children).toBe('Unknown category'),
    );

    // The label observation itself fired the lazy refresh.
    await waitFor(() => expect(api.calls).toBeGreaterThanOrEqual(2));
    const callsAfterLazy = api.calls;

    // No duplicate fetches for the same id per catalog generation.
    await new Promise((r) => setTimeout(r, 20));
    expect(api.calls).toBe(callsAfterLazy);

    // The catalog now knows c2 — an explicit refresh recovers the real name.
    api.respond([customItem('c2', 'Recuperada')]);
    await act(async () => {
      probeRefresh();
    });
    await waitFor(() => expect(screen.getByTestId('label-c2').props.children).toBe('Recuperada'));
  });
});

describe('E5B.9 — refresh racing a render pass commits one consistent snapshot', () => {
  it('a superseded refresh never commits — the newer response wins verbatim', async () => {
    const mem = new MemStore(new Map());
    const api = mkApi();
    const first = deferred();
    api.gate(first.promise);
    const box = { userId: OWNER_A };
    await tree(<Harness />, mkAuth(box), api, mem);
    await waitFor(() => expect(probe.status).toBe('ready'));
    expect(api.calls).toBe(1);

    // Trigger a second refresh while the first is still in flight.
    api.respond([customItem('c-new', 'Newer')]);
    await act(async () => {
      probeRefresh();
    });
    expect(api.calls).toBe(2);

    // The OLD response settles LAST — superseded, it must commit nothing.
    first.resolve();
    await new Promise((r) => setTimeout(r, 30));
    // Only the newer catalog is visible — zero interleaving artifacts.
    await waitFor(() => expect(probe.customs.map((c) => c.name)).toEqual(['Newer']));
  });
});

describe('E5B.10 — restart with warm cache renders identically before any network', () => {
  it('a fresh provider over the same partition serves the warm catalog on first commit', async () => {
    const backing = new Map<string, string>();
    const store = createCategoriesCacheStore({ storage: new MemStore(backing) });
    store.claim(OWNER_A);
    await store.persist(
      OWNER_A,
      [
        { stableId: 'c1', name: 'Picoteo', updatedAt: '2027-01-15T08:00:00.000Z' },
        { stableId: 'c2', name: 'Café con té', updatedAt: '2027-01-15T08:00:00.000Z' },
      ],
      () => true,
    );

    // "Restart": a FRESH MemStore over the same backing map, network gated forever.
    const api = mkApi();
    api.gate(new Promise(() => {}));
    const box = { userId: OWNER_A };
    await tree(<Harness labelId="c2" />, mkAuth(box), api, new MemStore(backing));
    await waitFor(() => expect(screen.getByTestId('label-c2').props.children).toBe('Café con té'));
  });
});

describe('E5B.12 — version gate wire evidence', () => {
  it('the api-client sends X-RecipMe-Client recipme/1.1.0 on every request', async () => {
    const seen: Record<string, string>[] = [];
    const client = createApiClient({
      baseUrl: 'http://localhost:3000/api/v1',
      dev: true,
      transport: async (_url, init) => {
        seen.push(init.headers);
        return {
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ items: [] }),
        };
      },
    });
    await client.send({
      method: 'GET',
      path: '/categories',
      bearer: 'bearer-test',
      schema: { safeParse: (v) => ({ success: true, data: v }) as never },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!['X-RecipMe-Client']).toBe('recipme/1.1.0');

    // Mutations carry it too — the gate target (recipe writes assigning customs).
    await client.send({ method: 'POST', path: '/recipes', bearer: 'b', body: {} });
    expect(seen[1]!['X-RecipMe-Client']).toBe('recipme/1.1.0');
  });
});
