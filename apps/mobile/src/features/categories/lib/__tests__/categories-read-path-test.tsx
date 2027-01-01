// React act environment before the reconciler initializes (see
// categories-provider-test.tsx for the mechanism).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { z } from 'zod';
import {
  recipeSchema,
  recipeListResponseSchema,
  recipeCategorySchema,
} from '@recipe-manager/shared';
import { getLocales } from 'expo-localization';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { AppText } from '@/design-system/components';
import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import {
  CategoriesProvider,
  useCategoryLabel,
  type CategoriesAuthSeam,
} from '../CategoriesProvider';
import type { CategoriesApi } from '../categories-api';
import { createCategoriesCacheStore } from '../categories-store';
import { isValidCategoryIdFormat } from '@/features/recipes/data/local-recipe';
import { GeneralInfoStep } from '@/features/recipes/components/editor/GeneralInfoStep';
import { emptyDraft } from '@/features/recipes/lib/recipe-draft';
import { MemStore } from '@/test-utils/mem-store';
import { CategoryChips } from '@/features/recipes/components/CategoryChips';

/**
 * E5B.7 / E5B.8 / E5B.11 / E5B.13 + EN/ES parity — the read-path rows
 * that are pure parse tables or consumer-level wiring (the provider
 * contract itself lives in categories-provider-test.tsx).
 */

const OWNER_A = 'a'.repeat(24);

const mkAuth = (): CategoriesAuthSeam =>
  ({
    status: 'authenticated',
    user: { id: OWNER_A },
    ownerContext: () => ({ gen: 1, sid: `sid-${OWNER_A}`, userId: OWNER_A, opSeq: 0 }) as never,
    authedRequest: async (run: (bearer: string) => Promise<unknown>) => run('bearer-test'),
  }) as never;

const offlineApi = (): CategoriesApi =>
  ({
    list: async () => {
      throw new Error('offline');
    },
  }) as never;

function Providers({ children, mem }: { children: React.ReactNode; mem: MemStore }) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <CategoriesProvider
          auth={mkAuth()}
          api={offlineApi()}
          cacheStoreFactory={() => createCategoriesCacheStore({ storage: mem })}
        >
          {children}
        </CategoriesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

async function memWithCustoms(items: { stableId: string; name: string }[]) {
  const mem = new MemStore(new Map());
  const store = createCategoriesCacheStore({ storage: mem });
  store.claim(OWNER_A);
  await store.persist(
    OWNER_A,
    items.map((i) => ({ ...i, updatedAt: '2027-01-15T08:00:00.000Z' })),
    () => true,
  );
  return mem;
}

function LabelProbe({ id }: { id: string }) {
  const label = useCategoryLabel(id);
  return (
    <AppText variant="body" testID={`label-${id}`}>
      {label}
    </AppText>
  );
}

/** Minimal valid wire recipe — categoryId injected per case. */
function wireRecipe(categoryId: string) {
  return {
    id: 'a1b2c3d4e5f6a7b8c9d0e1f2',
    clientId: 'client-1',
    title: 'Wire recipe',
    categoryId,
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    ingredients: [{ id: 'ing-1', customName: 'salt', toTaste: true }],
    steps: [{ id: 'st-1', text: 'Mix' }],
    photos: [],
    favorite: false,
    tags: [],
    source: { type: 'manual' },
    rev: 1,
    createdAt: '2027-01-15T08:00:00.000Z',
    updatedAt: '2027-01-15T08:00:00.000Z',
  };
}

describe('E5B.7/E5B.13 — validation relaxation parse table', () => {
  it('accepts well-formed custom stableIds and seed ids alike', () => {
    // Custom-id shapes the server may mint or accept (uuid-ish, slugs,
    // unicode, exactly the 64-char boundary) AND the four seeds.
    for (const id of [
      'mains',
      'tapas',
      'soups-salads',
      'desserts',
      'f47ac10b-58cc-4372-a567-0e02b2c3d479',
      'cafe-con-te',
      'categoría-cón-tildes',
      'x'.repeat(64),
    ]) {
      expect(isValidCategoryIdFormat(id)).toBe(true);
    }
  });

  it('rejects malformed strings fail-closed', () => {
    for (const bad of ['', '   ', 'x'.repeat(65), 42, null, undefined, {}, []]) {
      expect(isValidCategoryIdFormat(bad)).toBe(false);
    }
  });

  it('the widened wire schema parses custom ids and seeds, rejects garbage', () => {
    // Widened reader (post-5.1a): custom + seed both valid.
    expect(recipeSchema.safeParse(wireRecipe('f47ac10b-58cc-4372-a567-0e02b2c3d479')).success).toBe(
      true,
    );
    expect(recipeSchema.safeParse(wireRecipe('mains')).success).toBe(true);
    // Malformed still fails closed at the wire boundary.
    expect(recipeSchema.safeParse(wireRecipe('')).success).toBe(false);
    expect(recipeSchema.safeParse(wireRecipe('x'.repeat(65))).success).toBe(false);
  });
});

describe('E5B.11 — old-client simulation: pre-widening validators wedge exactly as documented', () => {
  // The exact pre-widening semantics pinned against the REAL artifact:
  // `recipeCategorySchema` — the closed seed enum that validated
  // categoryId before the 5.1a widening (design §3.3a) — still exists
  // in shared, so the simulation validates against the genuine
  // pre-widening contract, never a copy. Pages are z.array(recipe).
  const oldRecipeSchema = recipeSchema.extend({ categoryId: recipeCategorySchema });
  const oldPageSchema = z.array(oldRecipeSchema);

  it('one custom-categorized recipe fails the ENTIRE page parse — the documented wedge', () => {
    const page = [
      wireRecipe('mains'), // valid even for the old client
      wireRecipe('f47ac10b-58cc-4372-a567-0e02b2c3d479'), // the custom-categorized one
    ];
    // The wedge is whole-page: even the seed-categorized sibling is lost.
    expect(oldPageSchema.safeParse(page).success).toBe(false);
    // Fail-closed, never partial: a page of ONLY valid recipes parses.
    expect(oldPageSchema.safeParse([wireRecipe('mains')]).success).toBe(true);
    // The SAME page parses fine on the widened reader — pinning that the
    // wedge is the old validator, not the data.
    expect(z.array(recipeSchema).safeParse(page).success).toBe(true);
    expect(recipeListResponseSchema.safeParse({ items: page }).success).toBe(true);
  });

  it('the wedged device loses zero local data — local validation is format-only, never enum', () => {
    // §3.3a layer 3: local writes on the wedged device remain durable
    // because the wedge is in the READ parse, not local persistence.
    // The local format validator accepts the custom id — the record is
    // never destroyed nor corrupted locally.
    expect(isValidCategoryIdFormat('f47ac10b-58cc-4372-a567-0e02b2c3d479')).toBe(true);
  });
});

describe('E5B.8 — form picker lists seeds + customs, customs accessibly distinguished', () => {
  function renderStep(mem: MemStore) {
    const draft = emptyDraft();
    const photoHandlers = {
      onPickGallery: jest.fn(),
      onCaptureCamera: jest.fn(),
      onSetCover: jest.fn(),
      onRemove: jest.fn(),
      onReplace: jest.fn(),
      onMove: jest.fn(),
      onReorder: jest.fn(),
    };
    return render(
      <Providers mem={mem}>
        <GeneralInfoStep
          draft={draft}
          errors={{}}
          onPatch={jest.fn()}
          photoHandlers={photoHandlers}
        />
      </Providers>,
    );
  }

  it('custom options render with the badge inside the accessibility label', async () => {
    const mem = await memWithCustoms([
      { stableId: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', name: 'Picoteo' },
    ]);
    await renderStep(mem);
    // Offline refresh failure never blocks the cache-first catalog.
    await waitFor(() => screen.getByTestId('step-general-category-field'));
    await fireEvent.press(screen.getByTestId('step-general-category-field'));
    // Seeds are present exactly as before.
    expect(screen.getByTestId('step-general-category-option-mains')).toBeTruthy();
    // The custom appears in the SAME list...
    const customOption = screen.getByTestId(
      'step-general-category-option-f47ac10b-58cc-4372-a567-0e02b2c3d479',
    );
    expect(customOption).toBeTruthy();
    // ...distinguished accessibly: the badge is part of the option's
    // accessibility label ("Picoteo, Custom"), never color-only.
    expect(customOption.props.accessibilityLabel).toBe('Picoteo, Custom');
    expect(
      screen.getByTestId('step-general-category-accessory-f47ac10b-58cc-4372-a567-0e02b2c3d479'),
    ).toBeTruthy();
    // Seeds carry NO custom badge.
    expect(screen.queryByTestId('step-general-category-accessory-mains')).toBeNull();
  });
});

describe('E5B.3/E5B.5 — CategoryChips render the dynamic catalog fully offline', () => {
  it('custom chips render owner names from cache with zero network; unknown selected id falls back honestly', async () => {
    const mem = await memWithCustoms([{ stableId: 'chip-custom-1', name: 'Batch cooking' }]);
    const onSelect = jest.fn();
    await render(
      <Providers mem={mem}>
        <CategoryChips selected={undefined} onSelect={onSelect} />
      </Providers>,
    );
    // Seeds render localized, exactly as before 5.1b.
    await waitFor(() => screen.getByText('Mains'));
    // The custom chip renders the owner-given name fully offline —
    // cache-first, the failing refresh never blocks the row.
    await waitFor(() => screen.getByText('Batch cooking'));
  });

  it('a selected id the catalog cannot resolve renders the neutral chip, never hidden', async () => {
    const mem = await memWithCustoms([]);
    const onSelect = jest.fn();
    await render(
      <Providers mem={mem}>
        <CategoryChips selected="deep-linked-unknown-id" onSelect={onSelect} />
      </Providers>,
    );
    // The filter row stays honest: the unknown selection is visible as
    // the neutral fallback label rather than silently dropped.
    await waitFor(() => screen.getByText('Unknown category'));
  });
});

describe('EN/ES parity — the neutral fallback exists in both locales', () => {
  it('locale key parity for the categories namespace', () => {
    const enKeys = Object.keys(en)
      .filter((k) => k.startsWith('categories.'))
      .sort();
    const esKeys = Object.keys(es)
      .filter((k) => k.startsWith('categories.'))
      .sort();
    expect(esKeys).toEqual(enKeys);
    for (const k of enKeys) {
      // Values are either plain strings or i18n-js plural objects
      // ({ one, other }) — the catalog's documented pattern.
      for (const catalog of [en, es] as const) {
        const v = (catalog as unknown as Record<string, unknown>)[k];
        if (typeof v === 'string') {
          expect(v.trim().length).toBeGreaterThan(0);
        } else {
          const plural = v as { one: string; other: string };
          expect(plural.one.trim().length).toBeGreaterThan(0);
          expect(plural.other.trim().length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('the fallback renders the localized copy in an ES session', async () => {
    (getLocales as jest.Mock).mockReturnValueOnce([{ languageCode: 'es', languageTag: 'es-ES' }]);
    const mem = await memWithCustoms([]);
    await render(
      <Providers mem={mem}>
        <LabelProbe id="never-seen-id" />
      </Providers>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('label-never-seen-id').props.children).toBe(
        'Categoría desconocida',
      ),
    );
  });

  it('the fallback renders the localized copy in an EN session', async () => {
    const mem = await memWithCustoms([]);
    await render(
      <Providers mem={mem}>
        <LabelProbe id="never-seen-id" />
      </Providers>,
    );
    await waitFor(() =>
      expect(screen.getByTestId('label-never-seen-id').props.children).toBe('Unknown category'),
    );
  });
});
