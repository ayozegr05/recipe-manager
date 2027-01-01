import type { ImageSourcePropType } from 'react-native';
import type { MeasurementUnit, RecipeDifficulty } from '@recipe-manager/shared';
import gazpachoImg from '../../../../assets/demo/recipes/gazpacho.jpg';
import greekSaladImg from '../../../../assets/demo/recipes/greek-salad.jpg';
import guacamoleImg from '../../../../assets/demo/recipes/guacamole.jpg';
import hummusImg from '../../../../assets/demo/recipes/hummus.jpg';
import padThaiImg from '../../../../assets/demo/recipes/pad-thai.jpg';
import paellaImg from '../../../../assets/demo/recipes/paella-valenciana.jpg';
import pancakesImg from '../../../../assets/demo/recipes/pancakes.jpg';
import ratatouilleImg from '../../../../assets/demo/recipes/ratatouille.jpg';
import tiramisuImg from '../../../../assets/demo/recipes/tiramisu.jpg';
import tortillaImg from '../../../../assets/demo/recipes/tortilla-patatas.jpg';
import type { IngredientId } from './ingredients';

/**
 * Deterministic local demo dataset — stands in for the future API-backed
 * recipe collection. Fixtures are deliberately kept out of UI components
 * and shaped like the shared domain contracts (difficulty + measurement
 * units come from @recipe-manager/shared) so swapping this module for
 * repository calls later does not touch screens.
 *
 * Content language: recipe titles, descriptions, ingredient notes and
 * steps are Spanish — recipe content stays independent from the UI
 * locale by design. Instructions refer to ingredients by name, never by
 * quantity, so serving scaling can't desync them.
 *
 * Photos: bundled locally from Wikimedia Commons — see CREDITS.json in
 * the same folder as the assets for provenance and licenses.
 */

/**
 * Seed stable identifiers — never index by translated label.
 * Phase 5.1a type-compat widening (zero runtime change):
 * is now ANY valid category reference — a seed or a server-validated
 * custom stableId, mirroring the widened shared contract.
 * keeps the closed four-id union for the seed-only tables below. The
 * dynamic catalog (custom labels, unknown-id presentation) is 5.1b
 * scope — until then seed tables must NEVER be treated as exhaustive:
 * use , which returns undefined for non-seeds.
 */
export type SeedCategoryId = 'mains' | 'tapas' | 'soups-salads' | 'desserts';
export type CategoryId = string;

export const RECIPE_CATEGORIES: readonly SeedCategoryId[] = [
  'mains',
  'tapas',
  'soups-salads',
  'desserts',
] as const;

/** i18n key per SEED category id — filters stay id-based, labels localized. */
export const CATEGORY_LABEL_KEYS = {
  mains: 'categories.mains',
  tapas: 'categories.tapas',
  'soups-salads': 'categories.soups-salads',
  desserts: 'categories.desserts',
} as const;

/** Type-honest seed membership check — no casts. */
export function isSeedCategoryId(id: CategoryId): id is SeedCategoryId {
  return Object.prototype.hasOwnProperty.call(CATEGORY_LABEL_KEYS, id);
}

/** The literal union of seed i18n keys — exactly what `t()` accepts. */
export type SeedCategoryLabelKey = (typeof CATEGORY_LABEL_KEYS)[SeedCategoryId];

/**
 * Label-key lookup for ANY category reference — undefined for customs
 * until 5.1b ships the dynamic catalog. This is the only sanctioned
 * way to resolve labels from arbitrary recipe data.
 */
export function seedCategoryLabelKey(id: CategoryId): SeedCategoryLabelKey | undefined {
  return isSeedCategoryId(id) ? CATEGORY_LABEL_KEYS[id] : undefined;
}

export interface RecipeIngredient {
  /** Stable entry id, unique within the recipe. */
  id: string;
  /** Catalog reference when a canonical ingredient exists. */
  ingredientId?: IngredientId;
  /** Free-form name for ingredients outside the curated catalog. */
  customName?: string;
  /** Numeric base quantity for the recipe's base servings. */
  quantity?: number;
  unit?: MeasurementUnit;
  /** Non-numeric quantity flag — rendered as the localized "to taste". */
  toTaste?: boolean;
  /** Preparation note (recipe content language). */
  note?: string;
}

export interface RecipeStep {
  /** Stable step id within the recipe. */
  id: string;
  /** Optional short heading. */
  heading?: string;
  /** Instruction text — ingredient names only, no quantities. */
  text: string;
}

export interface DemoRecipe {
  /** Stable slug — also used as the route param. */
  id: string;
  title: string;
  description?: string;
  categoryId: CategoryId;
  /** Preparation time in minutes. */
  prepMinutes: number;
  /** Cooking time in minutes — omitted for no-cook recipes. */
  cookMinutes?: number;
  /** Total prep+cook time in minutes (prepMinutes + cookMinutes). */
  minutes: number;
  difficulty: RecipeDifficulty;
  /** Base serving count the ingredient quantities are written for. */
  servings: number;
  image: ImageSourcePropType;
  ingredients: readonly RecipeIngredient[];
  steps: readonly RecipeStep[];
  /** Extra searchable metadata (may include accents — matching is accent-insensitive). */
  tags: readonly string[];
}

export const DEMO_RECIPES: readonly DemoRecipe[] = [
  {
    id: 'paella-valenciana',
    title: 'Paella valenciana',
    description:
      'El clásico arroz seco valenciano con pollo, verduras y azafrán, cocinado en paellera.',
    categoryId: 'mains',
    prepMinutes: 20,
    cookMinutes: 40,
    minutes: 60,
    difficulty: 'hard',
    servings: 4,
    image: paellaImg,
    ingredients: [
      { id: 'paella-rice', ingredientId: 'rice', quantity: 400, unit: 'g', note: 'Variedad bomba' },
      {
        id: 'paella-chicken',
        ingredientId: 'chicken',
        quantity: 500,
        unit: 'g',
        note: 'En trozos',
      },
      { id: 'paella-beans', ingredientId: 'green-beans', quantity: 200, unit: 'g' },
      { id: 'paella-tomato', ingredientId: 'tomato', quantity: 2, unit: 'unit', note: 'Rallados' },
      { id: 'paella-oil', ingredientId: 'olive-oil', quantity: 60, unit: 'ml' },
      {
        id: 'paella-saffron',
        ingredientId: 'saffron',
        quantity: 1,
        unit: 'pinch',
        note: 'En hebras',
      },
      { id: 'paella-stock', ingredientId: 'chicken-stock', quantity: 1.5, unit: 'l' },
      { id: 'paella-salt', ingredientId: 'salt', toTaste: true },
    ],
    steps: [
      {
        id: 'paella-s1',
        heading: 'Sofrito',
        text: 'Calienta el aceite en la paellera y dora el pollo por todos lados. Añade las judías verdes y rehoga unos minutos.',
      },
      {
        id: 'paella-s2',
        heading: 'Tomate',
        text: 'Incorpora el tomate rallado y cocina hasta que pierda el agua y coja color.',
      },
      {
        id: 'paella-s3',
        heading: 'Caldo',
        text: 'Vierte el caldo caliente con el azafrán, prueba de sal y deja que rompa a hervir.',
      },
      {
        id: 'paella-s4',
        heading: 'El arroz',
        text: 'Reparte el arroz de forma uniforme y cocina a fuego fuerte 10 minutos y luego a fuego suave otros 8, sin remover.',
      },
      {
        id: 'paella-s5',
        heading: 'Reposo',
        text: 'Retira del fuego, cubre con un paño y deja reposar 5 minutos antes de servir.',
      },
    ],
    tags: ['arroz', 'rice', 'pollo', 'chicken', 'españa'],
  },
  {
    id: 'pad-thai',
    title: 'Pad thai',
    description: 'Fideos de arroz salteados con huevo, cacahuetes y lima, al estilo de Bangkok.',
    categoryId: 'mains',
    prepMinutes: 15,
    cookMinutes: 15,
    minutes: 30,
    difficulty: 'medium',
    servings: 2,
    image: padThaiImg,
    ingredients: [
      { id: 'padthai-noodles', ingredientId: 'rice-noodles', quantity: 150, unit: 'g' },
      { id: 'padthai-egg', ingredientId: 'egg', quantity: 2, unit: 'unit' },
      { id: 'padthai-peanuts', ingredientId: 'peanuts', quantity: 30, unit: 'g', note: 'Picados' },
      { id: 'padthai-lime', ingredientId: 'lime', quantity: 1, unit: 'unit' },
      { id: 'padthai-sprouts', ingredientId: 'bean-sprouts', quantity: 100, unit: 'g' },
      { id: 'padthai-fishsauce', ingredientId: 'fish-sauce', quantity: 2, unit: 'tbsp' },
      { id: 'padthai-sugar', ingredientId: 'sugar', quantity: 1, unit: 'tbsp' },
      { id: 'padthai-oil', ingredientId: 'olive-oil', quantity: 2, unit: 'tbsp' },
      { id: 'padthai-tamarind', customName: 'pasta de tamarindo', quantity: 1, unit: 'tbsp' },
    ],
    steps: [
      {
        id: 'padthai-s1',
        heading: 'Remojo',
        text: 'Hidrata los fideos de arroz en agua templada hasta que estén flexibles y escúrrelos.',
      },
      {
        id: 'padthai-s2',
        heading: 'Salsa',
        text: 'Mezcla la salsa de pescado con el azúcar y la pasta de tamarindo hasta disolver.',
      },
      {
        id: 'padthai-s3',
        heading: 'Salteado',
        text: 'En el wok con el aceite bien caliente, cuaja el huevo removiendo y añade los fideos y la salsa.',
      },
      {
        id: 'padthai-s4',
        heading: 'Final',
        text: 'Incorpora los brotes de soja, saltea un minuto más y sirve con cacahuete picado y lima.',
      },
    ],
    tags: ['noodles', 'tailandia', 'thai', 'gambas'],
  },
  {
    id: 'ratatouille',
    title: 'Ratatouille',
    description: 'Pisto provenzal de verduras asadas lentamente con aceite de oliva.',
    categoryId: 'mains',
    prepMinutes: 20,
    cookMinutes: 25,
    minutes: 45,
    difficulty: 'medium',
    servings: 4,
    image: ratatouilleImg,
    ingredients: [
      { id: 'rat-eggplant', ingredientId: 'eggplant', quantity: 1, unit: 'unit' },
      { id: 'rat-zucchini', ingredientId: 'zucchini', quantity: 2, unit: 'unit' },
      { id: 'rat-pepper', ingredientId: 'bell-pepper', quantity: 2, unit: 'unit' },
      { id: 'rat-tomato', ingredientId: 'tomato', quantity: 4, unit: 'unit', note: 'Maduros' },
      { id: 'rat-onion', ingredientId: 'onion', quantity: 1, unit: 'unit' },
      { id: 'rat-garlic', ingredientId: 'garlic', quantity: 3, unit: 'unit', note: 'Picados' },
      { id: 'rat-oil', ingredientId: 'olive-oil', quantity: 4, unit: 'tbsp' },
      { id: 'rat-salt', ingredientId: 'salt', toTaste: true },
      { id: 'rat-pepperblack', ingredientId: 'black-pepper', toTaste: true },
    ],
    steps: [
      {
        id: 'rat-s1',
        heading: 'Corte',
        text: 'Corta todas las verduras en dados generosos y pica el ajo.',
      },
      {
        id: 'rat-s2',
        heading: 'Base',
        text: 'Pochar la cebolla y el pimiento en el aceite hasta que estén tiernos.',
      },
      {
        id: 'rat-s3',
        heading: 'Verduras',
        text: 'Añade la berenjena y el calabacín y saltea unos minutos a fuego vivo.',
      },
      {
        id: 'rat-s4',
        heading: 'Cocción lenta',
        text: 'Incorpora el tomate y el ajo, baja el fuego y cocina tapado hasta que todo esté meloso. Salpimenta al final.',
      },
    ],
    tags: ['verduras', 'vegetables', 'francia', 'vegan'],
  },
  {
    id: 'tortilla-patatas',
    title: 'Tortilla de patatas',
    description: 'La tortilla española de siempre: jugosa por dentro, con cebolla dulce.',
    categoryId: 'tapas',
    prepMinutes: 15,
    cookMinutes: 25,
    minutes: 40,
    difficulty: 'medium',
    servings: 4,
    image: tortillaImg,
    ingredients: [
      { id: 'tor-potato', ingredientId: 'potato', quantity: 4, unit: 'unit', note: 'Medianas' },
      { id: 'tor-egg', ingredientId: 'egg', quantity: 6, unit: 'unit' },
      { id: 'tor-onion', ingredientId: 'onion', quantity: 1, unit: 'unit' },
      { id: 'tor-oil', ingredientId: 'olive-oil', quantity: 100, unit: 'ml' },
      { id: 'tor-salt', ingredientId: 'salt', toTaste: true },
    ],
    steps: [
      {
        id: 'tor-s1',
        heading: 'Patatas',
        text: 'Pela y corta las patatas en láminas finas; pica la cebolla en juliana.',
      },
      {
        id: 'tor-s2',
        heading: 'Confitado',
        text: 'Cuece las patatas y la cebolla en el aceite a fuego suave hasta que estén tiernas. Escurre bien.',
      },
      {
        id: 'tor-s3',
        heading: 'Mezcla',
        text: 'Bate los huevos, añade las patatas escurridas y la sal, y deja reposar unos minutos.',
      },
      {
        id: 'tor-s4',
        heading: 'Cuajado',
        text: 'Cuaja la mezcla en la sartén a fuego medio, dale la vuelta con un plato y termina de cuajar al gusto.',
      },
    ],
    tags: ['huevos', 'eggs', 'patata', 'potato', 'española'],
  },
  {
    id: 'hummus',
    title: 'Hummus',
    description: 'Crema suave de garbanzos con tahini, limón y un hilo de aceite de oliva.',
    categoryId: 'tapas',
    prepMinutes: 15,
    minutes: 15,
    difficulty: 'easy',
    servings: 4,
    image: hummusImg,
    ingredients: [
      { id: 'hum-chickpeas', ingredientId: 'chickpeas', quantity: 400, unit: 'g', note: 'Cocidos' },
      { id: 'hum-tahini', ingredientId: 'tahini', quantity: 60, unit: 'g' },
      { id: 'hum-lemon', ingredientId: 'lemon', quantity: 1, unit: 'unit', note: 'Solo el zumo' },
      { id: 'hum-garlic', ingredientId: 'garlic', quantity: 1, unit: 'unit', note: 'Pelado' },
      { id: 'hum-oil', ingredientId: 'olive-oil', quantity: 3, unit: 'tbsp' },
      { id: 'hum-cumin', ingredientId: 'cumin', quantity: 0.5, unit: 'tsp' },
      { id: 'hum-water', ingredientId: 'water', quantity: 50, unit: 'ml', note: 'Fría' },
      { id: 'hum-salt', ingredientId: 'salt', toTaste: true },
    ],
    steps: [
      {
        id: 'hum-s1',
        heading: 'Escurrido',
        text: 'Escurre los garbanzos reservando unos pocos enteros para decorar.',
      },
      {
        id: 'hum-s2',
        heading: 'Triturado',
        text: 'Tritura los garbanzos con el tahini, el zumo de limón, el ajo, el comino y el agua fría hasta obtener una crema fina.',
      },
      {
        id: 'hum-s3',
        heading: 'Emplatado',
        text: 'Sirve en un bol, forma un remolino, añade el aceite y los garbanzos reservados.',
      },
    ],
    tags: ['garbanzo', 'chickpea', 'dip', 'vegan'],
  },
  {
    id: 'guacamole',
    title: 'Guacamole',
    description: 'Aguacate machacado con lima, tomate y cilantro, para mojar al momento.',
    categoryId: 'tapas',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 4,
    image: guacamoleImg,
    ingredients: [
      { id: 'gua-avocado', ingredientId: 'avocado', quantity: 3, unit: 'unit', note: 'Maduros' },
      { id: 'gua-tomato', ingredientId: 'tomato', quantity: 1, unit: 'unit' },
      { id: 'gua-onion', ingredientId: 'onion', quantity: 0.5, unit: 'unit' },
      { id: 'gua-lime', ingredientId: 'lime', quantity: 1, unit: 'unit', note: 'Solo el zumo' },
      { id: 'gua-cilantro', ingredientId: 'cilantro', quantity: 1, unit: 'pinch', note: 'Picado' },
      { id: 'gua-salt', ingredientId: 'salt', toTaste: true },
      { id: 'gua-chile', customName: 'chile fresco', toTaste: true, note: 'Opcional' },
    ],
    steps: [
      {
        id: 'gua-s1',
        heading: 'Picado',
        text: 'Pica el tomate, la cebolla, el cilantro y el chile si lo usas.',
      },
      {
        id: 'gua-s2',
        heading: 'Machacado',
        text: 'Abre los aguacates, saca la pulpa y machácala con un tenedor dejando algo de textura.',
      },
      {
        id: 'gua-s3',
        heading: 'Mezcla',
        text: 'Mezcla todo con el zumo de lima, ajusta de sal y sirve enseguida.',
      },
    ],
    tags: ['aguacate', 'avocado', 'méxico', 'dip'],
  },
  {
    id: 'gazpacho',
    title: 'Gazpacho andaluz',
    description: 'Sopa fría de tomate maduro, pepino y pimiento, suave y refrescante.',
    categoryId: 'soups-salads',
    prepMinutes: 20,
    minutes: 20,
    difficulty: 'easy',
    servings: 4,
    image: gazpachoImg,
    ingredients: [
      { id: 'gaz-tomato', ingredientId: 'tomato', quantity: 1, unit: 'kg', note: 'Maduros' },
      { id: 'gaz-cucumber', ingredientId: 'cucumber', quantity: 0.5, unit: 'unit' },
      { id: 'gaz-pepper', ingredientId: 'bell-pepper', quantity: 0.5, unit: 'unit' },
      { id: 'gaz-bread', ingredientId: 'bread', quantity: 50, unit: 'g', note: 'Del día anterior' },
      { id: 'gaz-garlic', ingredientId: 'garlic', quantity: 1, unit: 'unit', note: 'Pelado' },
      { id: 'gaz-oil', ingredientId: 'olive-oil', quantity: 60, unit: 'ml' },
      { id: 'gaz-vinegar', ingredientId: 'vinegar', quantity: 2, unit: 'tbsp' },
      { id: 'gaz-salt', ingredientId: 'salt', toTaste: true },
      { id: 'gaz-water', ingredientId: 'water', quantity: 100, unit: 'ml', note: 'Fría' },
    ],
    steps: [
      {
        id: 'gaz-s1',
        heading: 'Troceado',
        text: 'Trocea el tomate, el pepino, el pimiento y el pan en el vaso de la batidora.',
      },
      {
        id: 'gaz-s2',
        heading: 'Triturado',
        text: 'Añade el ajo, el vinagre y la sal y tritura muy fino. Emulsiona con el aceite añadiéndolo en hilo.',
      },
      {
        id: 'gaz-s3',
        heading: 'Enfriado',
        text: 'Ajusta la textura con el agua fría, pasa por un colador si lo quieres fino y enfría al menos una hora.',
      },
    ],
    tags: ['tomate', 'tomato', 'cold soup', 'sopa fría', 'andalucía'],
  },
  {
    id: 'greek-salad',
    title: 'Ensalada griega',
    description: 'Horiatiki: tomate, pepino, feta y aceitunas con orégano y buen aceite.',
    categoryId: 'soups-salads',
    prepMinutes: 15,
    minutes: 15,
    difficulty: 'easy',
    servings: 2,
    image: greekSaladImg,
    ingredients: [
      { id: 'gre-tomato', ingredientId: 'tomato', quantity: 2, unit: 'unit' },
      { id: 'gre-cucumber', ingredientId: 'cucumber', quantity: 0.5, unit: 'unit' },
      { id: 'gre-feta', ingredientId: 'feta', quantity: 100, unit: 'g' },
      { id: 'gre-olives', ingredientId: 'black-olives', quantity: 80, unit: 'g' },
      {
        id: 'gre-onion',
        ingredientId: 'onion',
        quantity: 0.5,
        unit: 'unit',
        note: 'En plumas finas',
      },
      { id: 'gre-oil', ingredientId: 'olive-oil', quantity: 3, unit: 'tbsp' },
      { id: 'gre-vinegar', ingredientId: 'vinegar', quantity: 1, unit: 'tbsp' },
      { id: 'gre-oregano', ingredientId: 'oregano', quantity: 1, unit: 'pinch' },
      { id: 'gre-salt', ingredientId: 'salt', toTaste: true },
    ],
    steps: [
      {
        id: 'gre-s1',
        heading: 'Corte',
        text: 'Corta el tomate en gajos, el pepino en medias lunas y la cebolla en plumas finas.',
      },
      {
        id: 'gre-s2',
        heading: 'Montaje',
        text: 'Mezcla las verduras con las aceitunas y corona con un bloque de feta.',
      },
      {
        id: 'gre-s3',
        heading: 'Aliño',
        text: 'Aliña con el aceite, el vinagre, el orégano y una pizca de sal.',
      },
    ],
    tags: ['feta', 'greek', 'salad', 'pepino', 'cucumber'],
  },
  {
    id: 'tiramisu',
    title: 'Tiramisú',
    description: 'Capas de bizcochos empapados en café con una crema ligera de mascarpone.',
    categoryId: 'desserts',
    prepMinutes: 30,
    minutes: 30,
    difficulty: 'medium',
    servings: 6,
    image: tiramisuImg,
    ingredients: [
      { id: 'tir-ladyfingers', ingredientId: 'ladyfingers', quantity: 24, unit: 'unit' },
      { id: 'tir-mascarpone', ingredientId: 'mascarpone', quantity: 500, unit: 'g' },
      { id: 'tir-egg', ingredientId: 'egg', quantity: 4, unit: 'unit', note: 'Separados' },
      { id: 'tir-sugar', ingredientId: 'sugar', quantity: 100, unit: 'g' },
      {
        id: 'tir-coffee',
        ingredientId: 'coffee',
        quantity: 300,
        unit: 'ml',
        note: 'Frío y fuerte',
      },
      { id: 'tir-cocoa', ingredientId: 'cocoa', quantity: 2, unit: 'tbsp' },
    ],
    steps: [
      {
        id: 'tir-s1',
        heading: 'Crema',
        text: 'Bate las yemas con el azúcar hasta que blanqueen e incorpora el mascarpone.',
      },
      {
        id: 'tir-s2',
        heading: 'Claras',
        text: 'Monta las claras a punto de nieve y añádelas a la crema con movimientos envolventes.',
      },
      {
        id: 'tir-s3',
        heading: 'Capas',
        text: 'Empapa los bizcochos en el café y alterna capas de bizcocho y crema en una fuente.',
      },
      {
        id: 'tir-s4',
        heading: 'Reposo',
        text: 'Refrigera al menos 4 horas y espolvorea cacao justo antes de servir.',
      },
    ],
    tags: ['café', 'coffee', 'mascarpone', 'italia', 'postre'],
  },
  {
    id: 'pancakes',
    title: 'Tortitas',
    description: 'Tortitas esponjosas de desayuno, doradas por fuera y tiernas por dentro.',
    categoryId: 'desserts',
    prepMinutes: 10,
    cookMinutes: 15,
    minutes: 25,
    difficulty: 'easy',
    servings: 4,
    image: pancakesImg,
    ingredients: [
      { id: 'pan-flour', ingredientId: 'flour', quantity: 250, unit: 'g' },
      { id: 'pan-milk', ingredientId: 'milk', quantity: 300, unit: 'ml' },
      { id: 'pan-egg', ingredientId: 'egg', quantity: 2, unit: 'unit' },
      { id: 'pan-sugar', ingredientId: 'sugar', quantity: 30, unit: 'g' },
      { id: 'pan-butter', ingredientId: 'butter', quantity: 30, unit: 'g', note: 'Fundida' },
      { id: 'pan-bakingpowder', ingredientId: 'baking-powder', quantity: 2, unit: 'tsp' },
      { id: 'pan-salt', ingredientId: 'salt', quantity: 1, unit: 'pinch' },
    ],
    steps: [
      {
        id: 'pan-s1',
        heading: 'Secos',
        text: 'Mezcla la harina con el azúcar, la levadura y la sal en un bol grande.',
      },
      {
        id: 'pan-s2',
        heading: 'Líquidos',
        text: 'Añade la leche, los huevos y la mantequilla fundida; mezcla sin batir de más.',
      },
      {
        id: 'pan-s3',
        heading: 'Reposo',
        text: 'Deja reposar la masa unos minutos para que se asiente.',
      },
      {
        id: 'pan-s4',
        heading: 'Cocción',
        text: 'Cocina porciones de masa en la sartén a fuego medio hasta que salgan burbujas, da la vuelta y dora.',
      },
    ],
    tags: ['pancakes', 'desayuno', 'breakfast', 'syrup'],
  },
];
