import type { Messages } from './en';

/**
 * Spanish (es) catalog — must satisfy `Messages`, so a missing key is a
 * compile-time error. Runtime parity is also covered by a unit test.
 */
export const es: Messages = {
  'app.name': 'RecipMe',
  'app.tagline': 'Gestor de recetas inteligente',

  'home.apiStatus': 'API: %{status}',
  'home.status.connecting': 'conectando…',
  'home.status.connected': 'conectada',
  'home.status.unreachable': 'inaccesible',

  'common.retry': 'Reintentar',
  'common.cancel': 'Cancelar',
  'common.loading': 'Cargando…',
  'common.search.placeholder': 'Buscar',
  'common.language.title': 'Idioma',
  'common.language.auto': 'Idioma del sistema',
  'common.appearance.title': 'Apariencia',
  'common.appearance.light': 'Claro',
  'common.appearance.dark': 'Oscuro',
  'common.appearance.system': 'Sistema',

  'states.loading.title': 'Cargando',
  'states.empty.title': 'Aún no hay nada aquí',
  'states.error.title': 'Algo salió mal',
  'states.error.retry': 'Inténtalo de nuevo',

  'items.count': {
    one: '%{count} elemento',
    other: '%{count} elementos',
  },

  'dev.showcase.title': 'Vitrina del sistema de diseño',
  'dev.showcase.open': 'Abrir vitrina de componentes',
  'dev.showcase.section.buttons': 'Botones',
  'dev.showcase.section.inputs': 'Campos de texto',
  'dev.showcase.section.cards': 'Tarjetas',
  'dev.showcase.section.chips': 'Chips y badges',
  'dev.showcase.section.states': 'Estados',
  'dev.showcase.section.typography': 'Tipografía',
  'dev.showcase.demo.plural': '%{count} recetas',
  'dev.showcase.demo.interpolation': 'Hola, %{name}',
};
