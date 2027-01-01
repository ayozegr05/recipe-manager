// React act environment before the reconciler initializes — async
// provider commits (categories lane refresh) must process inside act
// scope or they queue forever (see categories-provider-test.tsx).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { createLocalRecipeStore } from '@/features/recipes/lib/local-recipe-store';
import { createCategoriesCacheStore } from '@/features/categories/lib/categories-store';
import type { CategoriesApi } from '@/features/categories/lib/categories-api';
import type { CategoriesAuthSeam } from '@/features/categories/lib/CategoriesProvider';
import { MemStore } from '@/test-utils/mem-store';
import RecipesScreen from '../(tabs)/index';

// expo-router: the screen reads ?category=, the grid navigates via
// router.push, and chip taps sync the route param via router.setParams.
const mockPush = jest.fn();
const mockNavigate = jest.fn();
const mockSetParams = jest.fn((params: Record<string, string | undefined>) => {
  // Mirror the router: set keys, drop undefined ones.
  for (const key of Object.keys(params)) {
    if (params[key] === undefined) delete mockRouteParams[key];
    else mockRouteParams[key] = params[key]!;
  }
});
let mockRouteParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    navigate: (...args: unknown[]) => mockNavigate(...args),
    setParams: (params: Record<string, string | undefined>) => mockSetParams(params),
  },
  useLocalSearchParams: () => mockRouteParams,
}));

describe('RecipesScreen (collection)', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockNavigate.mockClear();
    mockSetParams.mockClear();
    mockRouteParams = {};
  });

  it('renders branding, search, import CTA, chips and the full count', async () => {
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('RecipMe')).toBeTruthy();
    expect(screen.getByPlaceholderText('Search')).toBeTruthy();
    expect(screen.getByText('Import from social media')).toBeTruthy();
    expect(screen.getByText('All')).toBeTruthy();
    // Section header: localized title + dynamic count.
    expect(screen.getByText('Recipes')).toBeTruthy();
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('search narrows results and the count follows', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'paella');
    expect(screen.getByText('1 recipe')).toBeTruthy();
    expect(screen.getByText('Paella valenciana')).toBeTruthy();
    expect(screen.queryByText('Hummus')).toBeNull();
  });

  it('search matching is accent-insensitive', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'tiramisu');
    expect(screen.getByText('Tiramisú')).toBeTruthy();
  });

  it('clear button restores the full collection', async () => {
    await renderWithProviders(<RecipesScreen />);
    const input = screen.getByPlaceholderText('Search');
    await fireEvent.changeText(input, 'paella');
    await fireEvent.press(screen.getByLabelText('Cancel'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('category chip filters and "All" resets', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByText('Desserts'));
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
    expect(screen.queryByText('Paella valenciana')).toBeNull();
    await fireEvent.press(screen.getByText('All'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('applies the ?category= param from the categories screen', async () => {
    mockRouteParams = { category: 'tapas' };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('3 recipes')).toBeTruthy();
    expect(screen.getByText('Hummus')).toBeTruthy();
  });

  it('malformed category params are rejected at the navigation boundary', async () => {
    // Overlong garbage (>64 chars) violates the widened wire format —
    // fail-closed means the param never becomes a filter.
    mockRouteParams = { category: `x${'y'.repeat(64)}` };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('well-formed unknown category params honestly filter (stale-catalog doctrine)', async () => {
    // Phase 5.1b behavior change: a well-formed but unresolvable id IS
    // applied — the catalog may be stale and recipes referencing the id
    // must stay visible; ignoring the param would hide them. Zero
    // matches is the honest outcome when nothing references the id, and
    // the fallback chip keeps the active filter visibly labeled.
    mockRouteParams = { category: 'not-a-category' };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('No matches')).toBeTruthy();
    expect(screen.getByText('Unknown category')).toBeTruthy();
  });

  it('shows the no-results state for unmatched queries', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'sushi');
    expect(screen.getByText('No matches')).toBeTruthy();
  });

  it('card press pushes the recipe detail route', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Paella valenciana' }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/recipe/[id]',
      params: { id: 'paella-valenciana' },
    });
  });

  it('pins the chips row out of the screen flex distribution', async () => {
    await renderWithProviders(<RecipesScreen />);
    // Regression: the ScrollView must not shrink (clip) or grow (gap)
    // with the result count — its height is its own content.
    const style = StyleSheet.flatten(screen.getByTestId('category-chips').props.style);
    expect(style.flexGrow).toBe(0);
    expect(style.flexShrink).toBe(0);
  });

  it('re-applies the filter when the category param changes again', async () => {
    mockRouteParams = { category: 'tapas' };
    const { rerender } = await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('3 recipes')).toBeTruthy();
    // A second pick from the categories screen replaces the filter.
    mockRouteParams = { category: 'desserts' };
    await act(async () => {
      rerender(<RecipesScreen />);
    });
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
    expect(screen.queryByText('Hummus')).toBeNull();
  });

  it('re-applies the SAME category after the user cleared it via All', async () => {
    // Flow: Categories → Desserts → Recipes taps All → Categories →
    // Desserts again. The deep link only re-triggers because the chip
    // handler synced (cleared) the route param via setParams.
    mockRouteParams = { category: 'desserts' };
    const { rerender } = await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('2 recipes')).toBeTruthy();

    await fireEvent.press(screen.getByText('All'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
    expect(mockSetParams).toHaveBeenCalledWith({ category: undefined });
    expect(mockRouteParams.category).toBeUndefined(); // param consumed

    // Second identical deep link: the param changes undefined → desserts,
    // so the effect applies the filter again.
    mockRouteParams = { category: 'desserts' };
    await act(async () => {
      rerender(<RecipesScreen />);
    });
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
  });

  it('syncs the route param when a chip is picked manually', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByText('Mains'));
    expect(mockSetParams).toHaveBeenCalledWith({ category: 'mains' });
  });
});

// ---------------------------------------------------------------------------
// Pull-to-refresh — categories lane (Phase 5.1b audit correction P2)
// ---------------------------------------------------------------------------

const P2_OWNER = 'a'.repeat(24);

const p2Auth = (): CategoriesAuthSeam =>
  ({
    status: 'authenticated',
    user: { id: P2_OWNER },
    ownerContext: () => ({ gen: 1, sid: `sid-${P2_OWNER}`, userId: P2_OWNER, opSeq: 0 }) as never,
    authedRequest: async (run: (bearer: string) => Promise<unknown>) => run('bearer-test'),
  }) as never;

/** Pre-populates the owner's durable cache partition with customs. */
async function seededCategoriesMem(items: { stableId: string; name: string }[]) {
  const mem = new MemStore(new Map());
  const store = createCategoriesCacheStore({ storage: mem });
  store.claim(P2_OWNER);
  await store.persist(
    P2_OWNER,
    items.map((i) => ({ ...i, updatedAt: '2027-01-15T08:00:00.000Z' })),
    () => true,
  );
  return mem;
}

/**
 * Fires the pull gesture through the composite RefreshControl element.
 * RN strips testID off the native RCTRefreshControl host view, so the
 * honest query target is the composite component instance — the same
 * element the grid forwards verbatim into the list.
 */
function pullToRefresh() {
  // RN strips testID/props off the native RCTRefreshControl host view in
  // the test renderer, so the honest gesture target is the host element
  // reached through its fiber chain: the composite RefreshControl fiber
  // carries the original onRefresh handler the screen wired in. This is
  // the documented unstable_fiber escape hatch — used exactly once, for
  // a control RN renders opaque.
  const root = screen.root;
  if (!root) throw new Error('test renderer root not mounted');
  const host = root.queryAll((n) => n.type === 'RCTRefreshControl')[0];
  if (!host) throw new Error('RefreshControl host not rendered');
  type Fiberish = {
    memoizedProps?: { onRefresh?: unknown };
    return?: Fiberish | null;
  } | null;
  let fiber = (host as unknown as { unstable_fiber: Fiberish }).unstable_fiber;
  while (fiber) {
    const handler = fiber.memoizedProps?.onRefresh;
    if (typeof handler === 'function') {
      (handler as () => void)();
      return;
    }
    fiber = fiber.return ?? null;
  }
  throw new Error('RefreshControl onRefresh handler not found in fiber chain');
}

describe('pull-to-refresh — categories lane (Phase 5.1b P2)', () => {
  it('revalidates BOTH lanes on the gesture and surfaces renamed/new customs after reconnection', async () => {
    // Offline boot with a warm cache: the mount refresh fails, the
    // cached custom label keeps rendering honestly.
    const mem = await seededCategoriesMem([{ stableId: 'custom-1', name: 'Antiguo' }]);
    let offline = true;
    let listCalls = 0;
    const api: CategoriesApi = {
      list: async () => {
        listCalls += 1;
        if (offline) throw new Error('offline');
        return {
          items: [
            // Renamed in place (same stableId) + one brand-new custom —
            // exactly the §3.1b pull-refresh revalidation payload.
            {
              stableId: 'custom-1',
              ownerId: P2_OWNER,
              name: 'Renombrada',
              createdAt: '2027-01-15T08:00:00.000Z',
              updatedAt: '2027-01-16T08:00:00.000Z',
            },
            {
              stableId: 'custom-2',
              ownerId: P2_OWNER,
              name: 'Nueva',
              createdAt: '2027-01-16T08:00:00.000Z',
              updatedAt: '2027-01-16T08:00:00.000Z',
            },
          ],
        };
      },
    } as never;
    const recipeStore = createLocalRecipeStore();
    const hydrateSpy = jest.spyOn(recipeStore, 'hydrate');

    await renderWithProviders(<RecipesScreen />, {
      store: recipeStore,
      categories: {
        auth: p2Auth(),
        api,
        cacheStoreFactory: () => createCategoriesCacheStore({ storage: mem }),
      },
    });

    // Offline boot: cache-first render — the stale name is the honest label.
    await waitFor(() => expect(screen.getByText('Antiguo')).toBeTruthy());
    expect(screen.queryByText('Renombrada')).toBeNull();
    const callsAfterBoot = listCalls;
    expect(callsAfterBoot).toBeGreaterThanOrEqual(1);
    const hydrationsAfterBoot = hydrateSpy.mock.calls.length;
    expect(hydrationsAfterBoot).toBeGreaterThanOrEqual(1);

    // Reconnect + pull: the ONE explicit gesture revalidates both lanes.
    offline = false;
    await act(async () => {
      pullToRefresh();
    });

    // Renamed in place, new custom surfaced — catalog freshness visible.
    await waitFor(() => expect(screen.getByText('Renombrada')).toBeTruthy());
    expect(screen.getByText('Nueva')).toBeTruthy();
    expect(screen.queryByText('Antiguo')).toBeNull();
    // Categories lane fired exactly one NEW request for the gesture.
    expect(listCalls).toBe(callsAfterBoot + 1);
    // Recipes lane re-hydrated alongside — the lanes refresh as a unit.
    expect(hydrateSpy.mock.calls.length).toBeGreaterThan(hydrationsAfterBoot);
  });

  it('a failed refresh never loops and recovers only through an explicit gesture', async () => {
    const mem = await seededCategoriesMem([{ stableId: 'custom-1', name: 'Antiguo' }]);
    let offline = true;
    let listCalls = 0;
    const api: CategoriesApi = {
      list: async () => {
        listCalls += 1;
        if (offline) throw new Error('offline');
        return {
          items: [
            {
              stableId: 'custom-1',
              ownerId: P2_OWNER,
              name: 'Recuperada',
              createdAt: '2027-01-15T08:00:00.000Z',
              updatedAt: '2027-01-16T08:00:00.000Z',
            },
          ],
        };
      },
    } as never;

    await renderWithProviders(<RecipesScreen />, {
      categories: {
        auth: p2Auth(),
        api,
        cacheStoreFactory: () => createCategoriesCacheStore({ storage: mem }),
      },
    });
    await waitFor(() => expect(screen.getByText('Antiguo')).toBeTruthy());
    const callsAfterBoot = listCalls;

    // Pull while still offline — the failure must not wedge anything.
    await act(async () => {
      pullToRefresh();
    });
    await waitFor(() => expect(listCalls).toBe(callsAfterBoot + 1));

    // No retry loop: settle several macro-tasks and the count must be
    // frozen — recovery is exclusively user-driven.
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {});
    }
    expect(listCalls).toBe(callsAfterBoot + 1);
    expect(screen.getByText('Antiguo')).toBeTruthy();

    // Explicit gesture after reconnection recovers the catalog.
    offline = false;
    await act(async () => {
      pullToRefresh();
    });
    await waitFor(() => expect(screen.getByText('Recuperada')).toBeTruthy());
    expect(listCalls).toBe(callsAfterBoot + 2);
  });
});
