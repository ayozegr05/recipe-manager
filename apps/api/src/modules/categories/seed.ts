import { SEED_CATEGORY_IDS } from '@recipe-manager/shared';
import { Category } from './category.model';

/**
 * Seed categories (Phase 5.1a, design §3.1/D2). The four legacy enum
 * ids are conserved VERBATIM as global seeds — zero data migration of
 * existing recipes. Seeds carry their canonical English name; clients
 * render localized labels keyed by stableId.
 *
 * `localizedNames` feeds duplicate detection (design §3.1: a custom may
 * duplicate NOTHING — not even a seed name in any supported locale,
 * because chips/labels would collide visually). Values mirror the
 * mobile i18n catalogues (en.ts/es.ts) — static reference data,
 * deliberately duplicated server-side because the API must enforce
 * the rule without a client dependency.
 */
export interface SeedDefinition {
  stableId: (typeof SEED_CATEGORY_IDS)[number];
  name: string;
  localizedNames: string[];
}

export const SEED_DEFINITIONS: SeedDefinition[] = [
  {
    stableId: 'mains',
    name: 'Mains',
    localizedNames: ['Mains', 'Principales'],
  },
  {
    stableId: 'tapas',
    name: 'Tapas & dips',
    localizedNames: ['Tapas & dips', 'Tapas y dips'],
  },
  {
    stableId: 'soups-salads',
    name: 'Soups & salads',
    localizedNames: ['Soups & salads', 'Sopas y ensaladas'],
  },
  {
    stableId: 'desserts',
    name: 'Desserts',
    localizedNames: ['Desserts', 'Postres'],
  },
];

/**
 * Name normalization (design §3.1): trim, collapse inner whitespace,
 * then NFD + strip diacritics + lowercase for the duplicate key.
 * `Café  con  Té` → display `Café con Té`, key `cafe con te`.
 */
export function normalizeCategoryName(raw: string): { name: string; nameNormalized: string } {
  const name = raw.trim().replace(/\s+/g, ' ');
  const nameNormalized = name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  // The range above is U+0300–U+036F written literally — kept verbatim
  // because the bytes are what matters; the normalization behavior is
  // pinned by E5A.3 (design §3.1).
  return { name, nameNormalized };
}

/** Normalized keys of every seed name in every supported locale. */
export const SEED_NAME_KEYS: ReadonlySet<string> = new Set(
  SEED_DEFINITIONS.flatMap((d) =>
    d.localizedNames.map((n) => normalizeCategoryName(n).nameNormalized),
  ),
);

/**
 * Idempotent seed migration — upserts the four global rows by stableId.
 * Never mutates an existing seed's identity fields; safe to run at
 * every boot. NOT transactional: four independent upserts are each
 * atomic, and partial completion is harmless because the operation is
 * re-run idempotently.
 */
export async function ensureSeedCategories(): Promise<void> {
  await Promise.all(
    SEED_DEFINITIONS.map((def) =>
      Category.updateOne(
        { stableId: def.stableId },
        {
          $setOnInsert: {
            stableId: def.stableId,
            ownerId: null,
            name: def.name,
            nameNormalized: normalizeCategoryName(def.name).nameNormalized,
            writeEpoch: 0,
            deletedAt: null,
          },
        },
        { upsert: true },
      ),
    ),
  );
}
