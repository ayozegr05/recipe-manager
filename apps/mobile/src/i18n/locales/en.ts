/**
 * English message catalog — the source of truth for message keys.
 * `es.ts` must satisfy `typeof en` (compile-time key parity); a unit
 * test additionally verifies parity, fallback, interpolation and
 * pluralization at runtime.
 *
 * Interpolation uses %{name} placeholders (i18n-js). Plural entries are
 * { one, other } objects selected by the `count` option.
 */
export const en = {
  'app.name': 'RecipMe',
  'app.tagline': 'Smart recipe manager',

  'home.apiStatus': 'API: %{status}',
  'home.status.connecting': 'connecting…',
  'home.status.connected': 'connected',
  'home.status.unreachable': 'unreachable',

  'common.retry': 'Retry',
  'common.cancel': 'Cancel',
  'common.loading': 'Loading…',
  'common.search.placeholder': 'Search',
  'common.language.title': 'Language',
  'common.language.auto': 'System language',
  'common.language.es': 'Español',
  'common.language.en': 'English',
  'common.appearance.title': 'Appearance',
  'common.appearance.light': 'Light',
  'common.appearance.dark': 'Dark',
  'common.appearance.system': 'System',
  'common.comingSoon': 'Coming soon',

  'nav.recipes': 'Recipes',
  'nav.categories': 'Categories',
  'nav.add': 'Add',
  'nav.favorites': 'Favorites',
  'nav.settings': 'Settings',

  'recipes.importCta.title': 'Import from social media',
  'recipes.importCta.body':
    'Paste a link from Instagram, Facebook or TikTok to bring a recipe straight in.',
  'recipes.collection.title': 'Recipes',
  'recipes.count': {
    one: '%{count} recipe',
    other: '%{count} recipes',
  },
  'recipes.empty.title': 'No recipes yet',
  'recipes.empty.body': 'Your recipe collection will appear here.',
  'recipes.noResults.title': 'No matches',
  'recipes.noResults.body': 'Try a different search or category.',
  'recipes.minutes': '%{count} min',

  'categories.all': 'All',
  'categories.title': 'Categories',
  'categories.mains': 'Mains',
  'categories.tapas': 'Tapas & dips',
  'categories.soups-salads': 'Soups & salads',
  'categories.desserts': 'Desserts',

  'favorites.title': 'Favorites',
  'favorites.empty.title': 'No favorites yet',
  'favorites.empty.body': 'Tap the heart on any recipe to keep it here.',
  'favorites.add': 'Save to favorites',
  'favorites.remove': 'Remove from favorites',

  'add.title': 'Add recipe',
  'add.body':
    'Create a recipe manually or import one from social media — available in a later phase.',

  'recipeDetail.title': 'Recipe details',
  'recipeDetail.body': 'The full recipe view lands in a later phase.',
  'recipeDetail.notFound': 'Recipe not found',

  'settings.title': 'Settings',
  'settings.about.title': 'About',
  'settings.about.version': 'Version %{version}',
  'settings.developer.title': 'Developer',
  'settings.developer.showcase': 'Design system showcase',

  'states.loading.title': 'Loading',
  'states.empty.title': 'Nothing here yet',
  'states.error.title': 'Something went wrong',
  'states.error.retry': 'Try again',

  'items.count': {
    one: '%{count} item',
    other: '%{count} items',
  },

  'dev.showcase.title': 'Design system showcase',
  'dev.showcase.open': 'Open component showcase',
  'dev.showcase.section.buttons': 'Buttons',
  'dev.showcase.section.inputs': 'Inputs',
  'dev.showcase.section.cards': 'Cards',
  'dev.showcase.section.chips': 'Chips & badges',
  'dev.showcase.section.states': 'States',
  'dev.showcase.section.typography': 'Typography',
  'dev.showcase.demo.plural': '%{count} recipes',
  'dev.showcase.demo.interpolation': 'Hello, %{name}',
};

export type Messages = typeof en;
export type MessageKey = keyof Messages;
