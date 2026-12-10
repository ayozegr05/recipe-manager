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
  'common.appearance.title': 'Appearance',
  'common.appearance.light': 'Light',
  'common.appearance.dark': 'Dark',
  'common.appearance.system': 'System',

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
