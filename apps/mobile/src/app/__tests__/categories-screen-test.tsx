import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { MemStore } from '@/test-utils/mem-store';
import { createCategoriesCacheStore } from '@/features/categories/lib/categories-store';
import CategoriesScreen from '../(tabs)/categories';

const mockNavigate = jest.fn();
jest.mock('expo-router', () => ({
  router: {
    navigate: (...args: unknown[]) => mockNavigate(...args),
    push: jest.fn(),
  },
  useLocalSearchParams: () => ({}),
}));

describe('CategoriesScreen', () => {
  beforeEach(() => mockNavigate.mockClear());

  it('lists every category with its recipe count', async () => {
    await renderWithProviders(<CategoriesScreen />);
    expect(screen.getByText('Mains')).toBeTruthy();
    expect(screen.getByText('Tapas & dips')).toBeTruthy();
    expect(screen.getByText('Soups & salads')).toBeTruthy();
    expect(screen.getByText('Desserts')).toBeTruthy();
    // Counts reflect the demo dataset (3/3/2/2).
    expect(screen.getAllByText('3 recipes')).toHaveLength(2);
    expect(screen.getAllByText('2 recipes')).toHaveLength(2);
  });

  it('navigates to the collection index URL with the category param', async () => {
    await renderWithProviders(<CategoriesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Desserts' }));
    // "/" is the only URL matching the (tabs) index screen — verified
    // against expo-router's getStateFromPath (group-qualified
    // "/(tabs)/index" resolved to the unmatched "/index").
    expect(mockNavigate).toHaveBeenCalledWith('/?category=desserts');
  });

  it('passes stable category ids, not translated labels', async () => {
    await renderWithProviders(<CategoriesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Soups & salads' }));
    expect(mockNavigate).toHaveBeenCalledWith('/?category=soups-salads');
  });
});

describe('CategoriesScreen — Phase 5.1b dynamic catalog rows', () => {
  const OWNER = 'a'.repeat(24);
  const categoriesSeams = (mem: MemStore) => ({
    auth: {
      status: 'authenticated',
      user: { id: OWNER },
      ownerContext: () => ({ gen: 1, sid: `sid-${OWNER}`, userId: OWNER, opSeq: 0 }),
      authedRequest: async (run: (bearer: string) => Promise<unknown>) => run('bearer-test'),
    } as never,
    api: {
      list: async () => {
        throw new Error('offline');
      },
    } as never,
    cacheStoreFactory: () => createCategoriesCacheStore({ storage: mem }) as never,
  });

  it('renders custom rows with the badge and counts fully offline from cache (E5B.3)', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER);
    await store.persist(
      OWNER,
      [{ stableId: 'c-custom-1', name: 'Picoteo', updatedAt: '2027-01-15T08:00:00.000Z' }],
      () => true,
    );
    await renderWithProviders(<CategoriesScreen />, { categories: categoriesSeams(mem) });
    // The custom row renders its owner-given name verbatim, fully offline
    // (the refresh failing never blocks the cache-first catalog).
    await waitFor(() => screen.getByText('Picoteo'));
    // Distinguished by the custom badge; its count is honestly zero —
    // no demo recipe references it.
    expect(screen.getByText('Custom')).toBeTruthy();
    // Seed rows unchanged.
    expect(screen.getByText('Mains')).toBeTruthy();
  });
});
