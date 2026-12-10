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
  'common.language.es': 'Español',
  'common.language.en': 'English',
  'common.appearance.title': 'Apariencia',
  'common.appearance.light': 'Claro',
  'common.appearance.dark': 'Oscuro',
  'common.appearance.system': 'Sistema',
  'common.comingSoon': 'Próximamente',

  'nav.recipes': 'Recetas',
  'nav.categories': 'Categorías',
  'nav.add': 'Añadir',
  'nav.favorites': 'Favoritos',
  'nav.settings': 'Ajustes',

  'recipes.importCta.title': 'Importa desde redes',
  'recipes.importCta.body':
    'Pega un enlace de Instagram, Facebook o TikTok para traer una receta directamente.',
  'recipes.collection.title': 'Recetario',
  'recipes.count': {
    one: '%{count} receta',
    other: '%{count} recetas',
  },
  'recipes.empty.title': 'Aún no hay recetas',
  'recipes.empty.body': 'Tu colección de recetas aparecerá aquí.',
  'recipes.noResults.title': 'Sin resultados',
  'recipes.noResults.body': 'Prueba otra búsqueda o categoría.',
  'recipes.minutes': '%{count} min',

  'categories.all': 'Todas',
  'categories.title': 'Categorías',
  'categories.mains': 'Principales',
  'categories.tapas': 'Tapas y dips',
  'categories.soups-salads': 'Sopas y ensaladas',
  'categories.desserts': 'Postres',

  'favorites.title': 'Favoritos',
  'favorites.empty.title': 'Sin favoritos todavía',
  'favorites.empty.body': 'Toca el corazón de una receta para guardarla aquí.',
  'favorites.add': 'Guardar en favoritos',
  'favorites.remove': 'Quitar de favoritos',

  'add.title': 'Añadir receta',
  'add.body':
    'Crea una receta manualmente o impórtala desde redes sociales — disponible en una fase posterior.',

  'recipeDetail.title': 'Detalle de receta',
  'recipeDetail.body': 'La vista completa de la receta llega en una fase posterior.',
  'recipeDetail.notFound': 'Receta no encontrada',

  'settings.title': 'Ajustes',
  'settings.about.title': 'Acerca de',
  'settings.about.version': 'Versión %{version}',
  'settings.developer.title': 'Desarrollo',
  'settings.developer.showcase': 'Vitrina del sistema de diseño',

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
