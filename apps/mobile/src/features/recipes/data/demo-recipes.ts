import type { ImageSourcePropType } from 'react-native';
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

/**
 * Deterministic local demo dataset (Phase 2B) — stands in for the future
 * API-backed recipe collection. Fixtures are deliberately kept out of UI
 * components and shaped like the domain model so swapping this module for
 * repository calls later does not touch screens.
 *
 * Photos: bundled locally from Wikimedia Commons — see CREDITS.json in
 * the same folder as the assets for provenance and licenses.
 */

/** Stable identifiers — never index by translated label. */
export type CategoryId = 'mains' | 'tapas' | 'soups-salads' | 'desserts';

export const RECIPE_CATEGORIES: readonly CategoryId[] = [
  'mains',
  'tapas',
  'soups-salads',
  'desserts',
] as const;

/** i18n key per category id — filters stay id-based, labels localized. */
export const CATEGORY_LABEL_KEYS = {
  mains: 'categories.mains',
  tapas: 'categories.tapas',
  'soups-salads': 'categories.soups-salads',
  desserts: 'categories.desserts',
} as const;

export interface DemoRecipe {
  /** Stable slug — also used as the route param. */
  id: string;
  title: string;
  categoryId: CategoryId;
  /** Total prep+cook time in minutes. */
  minutes: number;
  image: ImageSourcePropType;
  /** Extra searchable metadata (may include accents — matching is accent-insensitive). */
  tags: readonly string[];
}

export const DEMO_RECIPES: readonly DemoRecipe[] = [
  {
    id: 'paella-valenciana',
    title: 'Paella valenciana',
    categoryId: 'mains',
    minutes: 60,
    image: paellaImg,
    tags: ['arroz', 'rice', 'pollo', 'chicken', 'españa'],
  },
  {
    id: 'pad-thai',
    title: 'Pad thai',
    categoryId: 'mains',
    minutes: 30,
    image: padThaiImg,
    tags: ['noodles', 'tailandia', 'thai', 'gambas'],
  },
  {
    id: 'ratatouille',
    title: 'Ratatouille',
    categoryId: 'mains',
    minutes: 45,
    image: ratatouilleImg,
    tags: ['verduras', 'vegetables', 'francia', 'vegan'],
  },
  {
    id: 'tortilla-patatas',
    title: 'Tortilla de patatas',
    categoryId: 'tapas',
    minutes: 40,
    image: tortillaImg,
    tags: ['huevos', 'eggs', 'patata', 'potato', 'española'],
  },
  {
    id: 'hummus',
    title: 'Hummus',
    categoryId: 'tapas',
    minutes: 15,
    image: hummusImg,
    tags: ['garbanzo', 'chickpea', 'dip', 'vegan'],
  },
  {
    id: 'guacamole',
    title: 'Guacamole',
    categoryId: 'tapas',
    minutes: 10,
    image: guacamoleImg,
    tags: ['aguacate', 'avocado', 'méxico', 'dip'],
  },
  {
    id: 'gazpacho',
    title: 'Gazpacho andaluz',
    categoryId: 'soups-salads',
    minutes: 20,
    image: gazpachoImg,
    tags: ['tomate', 'tomato', 'cold soup', 'sopa fría', 'andalucía'],
  },
  {
    id: 'greek-salad',
    title: 'Ensalada griega',
    categoryId: 'soups-salads',
    minutes: 15,
    image: greekSaladImg,
    tags: ['feta', 'greek', 'salad', 'pepino', 'cucumber'],
  },
  {
    id: 'tiramisu',
    title: 'Tiramisú',
    categoryId: 'desserts',
    minutes: 30,
    image: tiramisuImg,
    tags: ['café', 'coffee', 'mascarpone', 'italia', 'postre'],
  },
  {
    id: 'pancakes',
    title: 'Tortitas',
    categoryId: 'desserts',
    minutes: 25,
    image: pancakesImg,
    tags: ['pancakes', 'desayuno', 'breakfast', 'syrup'],
  },
];
