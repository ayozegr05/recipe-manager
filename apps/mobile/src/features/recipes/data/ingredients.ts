import type { MessageKey } from '@/i18n/locales/en';

/**
 * Local ingredient catalog — canonical definitions separated from the
 * recipe-specific quantities that reference them (Phase 2C). Stable ids
 * make catalog matching safe; localized labels cover curated entries,
 * while recipe entries may carry a free-form custom name when no catalog
 * entry matches. `aliases` exist for future catalog matching (Phase 5
 * search / import parsing), not consumed by UI yet.
 */

export type IngredientId =
  | 'olive-oil'
  | 'rice'
  | 'chicken'
  | 'green-beans'
  | 'tomato'
  | 'tomate-frito'
  | 'tomate-seco'
  | 'saffron'
  | 'chicken-stock'
  | 'salt'
  | 'black-pepper'
  | 'rice-noodles'
  | 'egg'
  | 'peanuts'
  | 'lime'
  | 'bean-sprouts'
  | 'fish-sauce'
  | 'sugar'
  | 'eggplant'
  | 'zucchini'
  | 'bell-pepper'
  | 'onion'
  | 'garlic'
  | 'potato'
  | 'chickpeas'
  | 'tahini'
  | 'lemon'
  | 'cumin'
  | 'water'
  | 'avocado'
  | 'cilantro'
  | 'cucumber'
  | 'bread'
  | 'vinegar'
  | 'feta'
  | 'black-olives'
  | 'oregano'
  | 'ladyfingers'
  | 'mascarpone'
  | 'coffee'
  | 'cocoa'
  | 'flour'
  | 'milk'
  | 'butter'
  | 'baking-powder';

export interface CatalogIngredient {
  id: IngredientId;
  /** i18n key for the localized display name. */
  labelKey: MessageKey;
  /** Alternative names for future matching — not user-facing yet. */
  aliases: readonly string[];
  /** Countable-piece noun for 'unit' quantities (e.g. garlic cloves); defaults to the generic unit label. */
  pieceKey?: MessageKey;
  /** True when a bundled photo exists in the asset registry. */
  hasImage: boolean;
}

/** Curated catalog — `hasImage` maps to the bundled asset registry. */
export const INGREDIENT_CATALOG: readonly CatalogIngredient[] = [
  {
    id: 'olive-oil',
    labelKey: 'ingredients.olive-oil',
    aliases: ['aceite de oliva', 'evoo', 'aceite'],
    hasImage: true,
  },
  { id: 'rice', labelKey: 'ingredients.rice', aliases: ['arroz', 'arroz bomba'], hasImage: true },
  { id: 'chicken', labelKey: 'ingredients.chicken', aliases: ['pollo'], hasImage: true },
  {
    id: 'green-beans',
    labelKey: 'ingredients.green-beans',
    aliases: ['judías verdes', 'bajoqueta'],
    hasImage: false,
  },
  { id: 'tomato', labelKey: 'ingredients.tomato', aliases: ['tomate'], hasImage: true },
  {
    id: 'tomate-frito',
    labelKey: 'ingredients.tomate-frito',
    aliases: ['tomate frito', 'salsa de tomate'],
    hasImage: false,
  },
  {
    id: 'tomate-seco',
    labelKey: 'ingredients.tomate-seco',
    aliases: ['tomate seco', 'tomate deshidratado'],
    hasImage: false,
  },
  { id: 'saffron', labelKey: 'ingredients.saffron', aliases: ['azafrán'], hasImage: false },
  {
    id: 'chicken-stock',
    labelKey: 'ingredients.chicken-stock',
    aliases: ['caldo de pollo', 'caldo'],
    hasImage: false,
  },
  { id: 'salt', labelKey: 'ingredients.salt', aliases: ['sal'], hasImage: false },
  {
    id: 'black-pepper',
    labelKey: 'ingredients.black-pepper',
    aliases: ['pimienta negra', 'pimienta'],
    hasImage: false,
  },
  {
    id: 'rice-noodles',
    labelKey: 'ingredients.rice-noodles',
    aliases: ['fideos de arroz', 'fideos'],
    hasImage: false,
  },
  { id: 'egg', labelKey: 'ingredients.egg', aliases: ['huevo', 'huevos'], hasImage: true },
  {
    id: 'peanuts',
    labelKey: 'ingredients.peanuts',
    aliases: ['cacahuetes', 'maní'],
    hasImage: false,
  },
  { id: 'lime', labelKey: 'ingredients.lime', aliases: ['lima'], hasImage: false },
  {
    id: 'bean-sprouts',
    labelKey: 'ingredients.bean-sprouts',
    aliases: ['brotes de soja'],
    hasImage: false,
  },
  {
    id: 'fish-sauce',
    labelKey: 'ingredients.fish-sauce',
    aliases: ['salsa de pescado', 'nam pla'],
    hasImage: false,
  },
  { id: 'sugar', labelKey: 'ingredients.sugar', aliases: ['azúcar'], hasImage: true },
  {
    id: 'eggplant',
    labelKey: 'ingredients.eggplant',
    aliases: ['berenjena', 'aubergine'],
    hasImage: true,
  },
  {
    id: 'zucchini',
    labelKey: 'ingredients.zucchini',
    aliases: ['calabacín', 'courgette'],
    hasImage: true,
  },
  { id: 'bell-pepper', labelKey: 'ingredients.bell-pepper', aliases: ['pimiento'], hasImage: true },
  { id: 'onion', labelKey: 'ingredients.onion', aliases: ['cebolla'], hasImage: true },
  {
    id: 'garlic',
    labelKey: 'ingredients.garlic',
    aliases: ['ajo'],
    pieceKey: 'pieces.garlic',
    hasImage: true,
  },
  { id: 'potato', labelKey: 'ingredients.potato', aliases: ['patata', 'patatas'], hasImage: true },
  {
    id: 'chickpeas',
    labelKey: 'ingredients.chickpeas',
    aliases: ['garbanzos', 'garbanzo'],
    hasImage: true,
  },
  {
    id: 'tahini',
    labelKey: 'ingredients.tahini',
    aliases: ['tahina', 'pasta de sésamo'],
    hasImage: false,
  },
  { id: 'lemon', labelKey: 'ingredients.lemon', aliases: ['limón'], hasImage: true },
  { id: 'cumin', labelKey: 'ingredients.cumin', aliases: ['comino'], hasImage: false },
  { id: 'water', labelKey: 'ingredients.water', aliases: ['agua'], hasImage: false },
  { id: 'avocado', labelKey: 'ingredients.avocado', aliases: ['aguacate'], hasImage: true },
  {
    id: 'cilantro',
    labelKey: 'ingredients.cilantro',
    aliases: ['coriander', 'cilantro fresco'],
    hasImage: false,
  },
  { id: 'cucumber', labelKey: 'ingredients.cucumber', aliases: ['pepino'], hasImage: true },
  { id: 'bread', labelKey: 'ingredients.bread', aliases: ['pan'], hasImage: false },
  {
    id: 'vinegar',
    labelKey: 'ingredients.vinegar',
    aliases: ['vinagre', 'vinagre de jerez'],
    hasImage: false,
  },
  { id: 'feta', labelKey: 'ingredients.feta', aliases: ['queso feta'], hasImage: true },
  {
    id: 'black-olives',
    labelKey: 'ingredients.black-olives',
    aliases: ['aceitunas negras', 'aceitunas'],
    hasImage: false,
  },
  { id: 'oregano', labelKey: 'ingredients.oregano', aliases: ['orégano'], hasImage: false },
  {
    id: 'ladyfingers',
    labelKey: 'ingredients.ladyfingers',
    aliases: ['bizcochos de soletilla', 'savoiardi'],
    hasImage: false,
  },
  {
    id: 'mascarpone',
    labelKey: 'ingredients.mascarpone',
    aliases: ['queso mascarpone'],
    hasImage: false,
  },
  {
    id: 'coffee',
    labelKey: 'ingredients.coffee',
    aliases: ['café', 'café espresso'],
    hasImage: true,
  },
  {
    id: 'cocoa',
    labelKey: 'ingredients.cocoa',
    aliases: ['cacao en polvo', 'cacao'],
    hasImage: false,
  },
  {
    id: 'flour',
    labelKey: 'ingredients.flour',
    aliases: ['harina', 'harina de trigo'],
    hasImage: true,
  },
  { id: 'milk', labelKey: 'ingredients.milk', aliases: ['leche'], hasImage: false },
  { id: 'butter', labelKey: 'ingredients.butter', aliases: ['mantequilla'], hasImage: true },
  {
    id: 'baking-powder',
    labelKey: 'ingredients.baking-powder',
    aliases: ['levadura química', 'polvo de hornear'],
    hasImage: false,
  },
];

const BY_ID = new Map(INGREDIENT_CATALOG.map((entry) => [entry.id, entry]));

export function getCatalogIngredient(id: IngredientId): CatalogIngredient | undefined {
  return BY_ID.get(id);
}

/** Type guard for strings arriving from untyped sources (storage, input). */
export function isIngredientId(value: string): value is IngredientId {
  return BY_ID.has(value as IngredientId);
}
