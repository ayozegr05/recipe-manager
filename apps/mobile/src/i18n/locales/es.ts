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
  'common.close': 'Cerrar',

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
  'categories.unknown': 'Categoría desconocida',
  'categories.customBadge': 'Personalizada',

  // Phase 5.1c — gestión de categorías personalizadas (crear/renombrar/eliminar).
  'categories.manage.createCta': 'Nueva categoría',
  'categories.manage.createTitle': 'Nueva categoría',
  'categories.manage.renameTitle': 'Renombrar categoría',
  'categories.manage.nameLabel': 'Nombre de la categoría',
  'categories.manage.namePlaceholder': 'p. ej. Asados del domingo',
  'categories.manage.create': 'Crear categoría',
  'categories.manage.save': 'Guardar',
  'categories.manage.renameA11y': 'Renombrar %{name}',
  'categories.manage.deleteA11y': 'Eliminar %{name}',
  'categories.manage.limitReached':
    'Has alcanzado el límite de %{count} categorías personalizadas. Elimina una para crear otra.',
  'categories.manage.errorRequired': 'Escribe un nombre para la categoría',
  'categories.manage.errorTooLong': 'Usa 40 caracteres como máximo',
  'categories.manage.errorDuplicate': 'Ya tienes una categoría con este nombre',
  'categories.manage.errorLimit':
    'Límite de categorías personalizadas alcanzado: elimina una antes de crear otra',
  'categories.manage.errorUncertain':
    'No pudimos confirmar el cambio — puede que ya se haya aplicado. Revisa tus categorías antes de reintentarlo.',
  'categories.manage.errorFailed': 'No se pudo completar el cambio — inténtalo de nuevo',
  'categories.manage.errorNotFound': 'Esta categoría ya no existe',
  'categories.manage.errorUpgrade':
    'Actualiza RecipMe en este dispositivo para gestionar categorías',
  'categories.manage.errorConcurrent':
    'Esta categoría se estaba modificando al mismo tiempo — inténtalo de nuevo',
  'categories.manage.deleteTitle': 'Eliminar categoría',
  'categories.manage.deleteBody': {
    one: '%{count} receta de “%{name}” se moverá a la categoría que elijas. Esto no se puede deshacer.',
    other:
      '%{count} recetas de “%{name}” se moverán a la categoría que elijas. Esto no se puede deshacer.',
  },
  'categories.manage.deleteEmptyBody':
    '“%{name}” no tiene recetas en este dispositivo. Aun así debes elegir un destino — las recetas que aparezcan al sincronizar se moverán ahí. La categoría se eliminará permanentemente.',
  'categories.manage.reassignLabel': 'Mover las recetas a',
  'categories.manage.reassignPlaceholder': 'Elige una categoría',
  'categories.manage.errorReassignRequired': 'Elige a dónde irán las recetas',
  'categories.manage.errorReassignInvalid': 'Elige una categoría de destino distinta',
  'categories.manage.errorTargetGone': 'La categoría de destino ya no existe — elige otra',
  'categories.manage.deleteConfirm': 'Eliminar permanentemente',

  'favorites.title': 'Favoritos',
  'favorites.empty.title': 'Sin favoritos todavía',
  'favorites.empty.body': 'Toca el corazón de una receta para guardarla aquí.',
  'favorites.add': 'Guardar en favoritos',
  'favorites.remove': 'Quitar de favoritos',
  // Phase 5.2 — rechazos tipados del toggle: cada copia nombra su causa
  // real y nunca afirma la de otra (§3.6 — nunca inferida).
  'favorites.rejected.sync-remote-failed':
    'No se pueden cambiar los favoritos ahora — tus recetas no se pudieron verificar contra el servidor al arrancar la app. Reconecta y actualiza, luego inténtalo de nuevo. No se cambió nada.',
  'favorites.rejected.local-storage-error':
    'No se pueden cambiar los favoritos ahora — este dispositivo no pudo leer sus datos almacenados. No se cambió nada.',
  'favorites.rejected.local-persist-error':
    'No se pueden cambiar los favoritos ahora — se alcanzó el servidor, pero los datos no se pudieron guardar en este dispositivo. No se cambió nada.',
  'favorites.rejected.corrupt':
    'No se pueden cambiar los favoritos ahora — los datos almacenados en este dispositivo son ilegibles. No se cambió nada.',
  'favorites.rejected.timeout':
    'No se pueden cambiar los favoritos ahora — este dispositivo tardó demasiado en leer sus datos almacenados. No se cambió nada.',
  'favorites.rejected.stale-owner':
    'No se pueden cambiar los favoritos ahora — la sesión cambió durante la sincronización. Inténtalo de nuevo. No se cambió nada.',
  'favorites.rejected.unknown':
    'No se pueden cambiar los favoritos ahora — no se cambió nada. Inténtalo más tarde.',
  'favorites.rejected.device-save-failed':
    'No se pudo guardar el favorito en este dispositivo — no se cambió nada.',
  'favorites.rejected.dismiss': 'Descartar',

  'add.title': 'Añadir receta',
  'add.body':
    'Crea una receta manualmente o impórtala desde redes sociales — disponible en una fase posterior.',

  'recipeDetail.title': 'Detalle de receta',
  'recipeDetail.notFound': 'Receta no encontrada',
  'recipeDetail.servings': 'Raciones',
  'recipeDetail.decreaseServing': 'Reducir raciones',
  'recipeDetail.increaseServing': 'Aumentar raciones',
  'recipeDetail.prep': 'Preparación',
  'recipeDetail.cook': 'Cocción',
  'recipeDetail.total': 'Total',
  'recipeDetail.difficultyLabel': 'Dificultad',
  'recipeDetail.difficulty.easy': 'Fácil',
  'recipeDetail.difficulty.medium': 'Media',
  'recipeDetail.difficulty.hard': 'Difícil',
  'recipeDetail.ingredients': 'Ingredientes',
  'recipeDetail.steps': 'Preparación',
  'recipeDetail.stepsHint': 'Pulsa cada paso para marcarlo como completado',
  'recipeDetail.progress': '%{done} de %{total}',
  'recipeDetail.reset': 'Reiniciar',
  'recipeDetail.allDone': '¡Todos los pasos completos — buen provecho!',
  'recipeDetail.markPrepared': 'Marcar preparado',
  'recipeDetail.unmarkPrepared': 'Desmarcar preparado',
  'recipeDetail.stepCheck': 'Marcar paso hecho',
  'recipeDetail.stepUncheck': 'Desmarcar paso',
  'recipeDetail.stepLabel': 'Paso %{n}',
  'recipeDetail.photoPosition': 'Foto %{current} de %{total}',
  'recipeDetail.menu': 'Opciones de la receta',
  'recipeDetail.delete': 'Eliminar receta',
  'recipeDetail.deleting': 'Eliminando…',
  'recipeDetail.deleteTitle': '¿Eliminar esta receta?',
  'recipeDetail.deleteBody': 'La receta se eliminará de forma permanente. No se puede deshacer.',
  'recipeDetail.deleteError': 'No se pudo eliminar la receta — inténtalo de nuevo.',
  'recipeDetail.pending.title': 'Un cambio anterior no se pudo confirmar',
  'recipeDetail.pending.body':
    'La última edición o eliminación de esta receta quedó sin verificar. Puedes reintentarla con la revisión original o descartarla.',
  'recipeDetail.pending.noIntent':
    'El cambio pendiente no quedó guardado en este dispositivo, así que no puede reintentarse. Puedes descartar el bloqueo o esperar a la próxima sincronización.',
  'recipeDetail.pending.retry': 'Reintentar',
  'recipeDetail.pending.retrying': 'Reintentando…',
  'recipeDetail.pending.discard': 'Descartar',
  'recipeDetail.pending.discardWarning':
    'Descartar solo desbloquea esta receta en este dispositivo — no cancela nada en el servidor. Si el cambio llegó a aplicarse, aparecerá en la próxima sincronización.',
  'recipeDetail.pending.discardConfirm': 'Descartar de todos modos',

  'add.create': 'Crear manualmente',
  'add.importLink': 'Importar desde un enlace',
  'add.importText': 'Importar desde texto',
  'add.chooseAction': '¿Qué quieres hacer?',

  'recipeEditor.title': 'Nueva receta',
  'recipeEditor.editTitle': 'Editar receta',
  'recipeEditor.edit': 'Editar receta',
  'recipeEditor.previewTitle': 'Vista previa',
  'recipeEditor.preview': 'Vista previa',
  'recipeEditor.save': 'Guardar',
  'recipeEditor.saving': 'Guardando…',
  'recipeEditor.saved': 'Receta guardada',
  'recipeEditor.saveBlocked':
    'No se pudo verificar el guardado anterior. Tus cambios siguen en este formulario mientras la app siga abierta — si la cierras o la reinicias, podrían perderse.',
  'recipeEditor.saveError':
    'No se pudo guardar la receta. Tus cambios se conservan — inténtalo de nuevo.',
  'recipeEditor.stepCount': 'Paso %{current} de %{total}',
  'recipeEditor.step.general': 'General',
  'recipeEditor.step.ingredients': 'Ingredientes',
  'recipeEditor.step.steps': 'Preparación',
  'recipeEditor.next': 'Siguiente',
  'recipeEditor.back': 'Anterior',
  'recipeEditor.discard.title': '¿Descartar cambios?',
  'recipeEditor.discard.body': 'Tienes cambios sin guardar que se perderán.',
  'recipeEditor.discard.confirm': 'Descartar',
  'recipeEditor.discard.keep': 'Seguir editando',
  'recipeEditor.photos': 'Fotografías',
  'recipeEditor.photosCount': '%{count} de %{max} fotografías',
  'recipeEditor.source.title': 'Añadir foto',
  'recipeEditor.source.gallery': 'Galería',
  'recipeEditor.source.camera': 'Cámara',
  'recipeEditor.addPhotosHint': 'Hasta %{max} imágenes por receta',
  'recipeEditor.photoDenied':
    'Permiso denegado — actívalo en los ajustes del sistema para añadir fotos.',
  'recipeEditor.photoError': 'No se pudo añadir la foto — inténtalo de nuevo.',
  'recipeEditor.setCover': 'Marcar como portada',
  'recipeEditor.isCover': 'Foto de portada',
  'recipeEditor.removePhoto': 'Eliminar foto',
  'recipeEditor.moveLeft': 'Mover foto antes',
  'recipeEditor.moveRight': 'Mover foto después',
  'recipeEditor.field.title': 'Nombre',
  'recipeEditor.field.description': 'Descripción',
  'recipeEditor.field.category': 'Categoría',
  'recipeEditor.field.servings': 'Raciones',
  'recipeEditor.field.prep': 'Prep.',
  'recipeEditor.field.cook': 'Cocción',
  'recipeEditor.minShort': 'min',
  'recipeEditor.field.total': 'Tiempo total',
  'recipeEditor.field.difficulty': 'Dificultad',
  'recipeEditor.addIngredient': 'Añadir ingrediente',
  'recipeEditor.searchIngredient': 'Buscar ingredientes…',
  'recipeEditor.customIngredient': 'Ingrediente personalizado',
  'recipeEditor.customName': 'Nombre (p. ej. tamarindo)',
  'recipeEditor.quantity': 'Cantidad',
  'recipeEditor.unit': 'Unidad',
  'recipeEditor.toTaste': 'Al gusto',
  'recipeEditor.note': 'Nota de preparación',
  'recipeEditor.placeholder.title': 'Escribe un nombre',
  'recipeEditor.placeholder.description': 'Describe tu receta...',
  'recipeEditor.placeholder.note': 'Ej. Picada finamente...',
  'recipeEditor.placeholder.quantity': 'Pon una cantidad',
  'recipeEditor.toTasteHint': 'No necesita cantidad',
  'recipeEditor.noResults': 'Ningún ingrediente coincide con la búsqueda',
  'recipeEditor.editIngredient': 'Editar ingrediente',
  'recipeEditor.removeIngredient': 'Eliminar ingrediente',
  'recipeEditor.reorder': 'Reordenar',
  'recipeEditor.duplicate.title': 'Ingrediente duplicado',
  'recipeEditor.duplicate.body':
    'Ya has añadido %{name} a esta receta (%{existing}). ¿Qué quieres hacer?',
  'recipeEditor.duplicate.bodyUnit':
    'Ya has añadido %{name} a esta receta con otra unidad (%{existing}).',
  'recipeEditor.duplicate.toTasteBody': 'Ya has añadido %{name} al gusto a esta receta.',
  'recipeEditor.duplicate.sum': 'Sumar las cantidades',
  'recipeEditor.duplicate.separate': 'Añadir por separado',
  'recipeEditor.duplicate.ok': 'Entendido',
  'recipeEditor.dragHandleHint':
    'Mantén pulsado para arrastrar, o usa el menú de acciones para subir o bajar',
  'recipeEditor.moveUp': 'Subir',
  'recipeEditor.moveDown': 'Bajar',
  'recipeEditor.movedTo': 'Movido a la posición %{n} de %{total}',
  'recipeEditor.addStep': 'Añadir paso',
  'recipeEditor.stepPlaceholder': 'Describe el paso…',
  'recipeEditor.stepLabel': 'Paso %{n}',
  'recipeEditor.removeStep': 'Eliminar paso',
  'recipeEditor.dragHint': 'Mantén pulsado el asa y arrastra para reordenar',
  'recipeEditor.errors.titleRequired': 'El nombre es obligatorio',
  'recipeEditor.errors.categoryRequired': 'Elige una categoría',
  'recipeEditor.errors.categoryUnresolved': 'Esta categoría no está disponible — elige una válida',
  'recipeEditor.errors.difficultyRequired': 'Elige una dificultad',
  'recipeEditor.errors.servingsInvalid': 'Las raciones deben estar entre %{min} y %{max}',
  'recipeEditor.errors.prepInvalid': 'Introduce un tiempo de preparación válido',
  'recipeEditor.errors.cookInvalid': 'Introduce un tiempo de cocción válido o déjalo vacío',
  'recipeEditor.errors.photosLimit': 'Máximo %{max} fotografías',
  'recipeEditor.errors.ingredientsRequired': 'Añade al menos un ingrediente',
  'recipeEditor.errors.ingredientEntryInvalid':
    'Revisa las cantidades y nombres de los ingredientes',
  'recipeEditor.errors.ingredientNameInvalid':
    'Elige un ingrediente del catálogo o escribe un nombre',
  'recipeEditor.errors.ingredientQuantityInvalid':
    'Introduce una cantidad positiva y unidad, o marca al gusto',
  'recipeEditor.errors.quantityInvalid':
    'Introduce una cantidad positiva (p. ej. 200, 1,5, ½, 1/2)',
  'recipeEditor.errors.stepsRequired': 'Añade al menos un paso',
  'recipeEditor.errors.stepEmpty': 'Los pasos no pueden estar vacíos',
  'recipeEditor.errors.nameRequired': 'Introduce un nombre',
  'recipeEditor.errors.stepPending': 'Completa o elimina el paso vacío primero',
  'recipeEditor.searchTitle': 'Buscar ingrediente',
  'recipeEditor.backToCatalog': 'Volver a la lista',
  'recipeEditor.addPhotos': 'Añadir fotografías',
  'recipeEditor.replacePhoto': 'Sustituir foto',
  'recipeEditor.pickCategory': 'Elige una categoría',
  'recipeEditor.pickUnit': 'Selecciona una unidad',

  // ── Phase 4F.2 — operaciones de fotos en recetas sincronizadas ──
  'recipeEditor.photosImmediateHint':
    'Las fotos se suben o eliminan al instante — descartar el texto no revierte los cambios de fotos ya aplicados.',
  'recipeEditor.photoState.queued': 'Foto en cola para subir',
  'recipeEditor.photoState.uploading': 'Subiendo foto',
  'recipeEditor.photoState.confirming': 'Confirmando foto',
  'recipeEditor.photoState.error': 'No se pudo completar la operación de la foto',
  'recipeEditor.photoState.held': 'Foto en pausa',
  'recipeEditor.photoState.cancelled': 'Subida cancelada',
  'recipeEditor.photoState.recovery': 'Foto pendiente de revisión',
  'recipeEditor.photoState.deleting': 'Eliminando foto',
  'recipeEditor.photoOp.retry': 'Reintentar',
  'recipeEditor.photoOp.discard': 'Descartar',
  'recipeEditor.photoOp.cancel': 'Cancelar subida',
  'recipeEditor.photoOp.resume': 'Reanudar',
  'recipeEditor.photoChainHeld': 'Estas fotos están pausadas porque la receta cambió.',
  'recipeEditor.photoChainHeldRetry': 'Reintentar',
  'recipeEditor.photoChainHeldDiscard': 'Descartar',
  'recipeEditor.photoCancelled': 'Subida cancelada — no se reanudará sola.',
  'recipeEditor.photoRecovery': 'Estas fotos quedaron pendientes al cerrarse la app.',
  'recipeEditor.photoRecoveryResume': 'Reanudar',
  'recipeEditor.photoRecoveryHint': 'Reanudar continúa todas las subidas de fotos pendientes.',
  'recipeEditor.photoRecoveryCappedHint':
    'Estas subidas ya agotaron todos los intentos disponibles. Descártalas para seguir editando; los archivos originales permanecen en este dispositivo.',
  'recipeEditor.photoRemoveConfirmTitle': '¿Eliminar foto?',
  'recipeEditor.photoRemoveConfirmBody':
    'La foto se elimina de la receta sincronizada en el servidor. La copia guardada en este dispositivo se conserva.',
  'recipeEditor.photoRemoveConfirmAction': 'Eliminar',
  'recipeEditor.photoLimitHint': 'Has alcanzado el límite de 3 fotos.',
  'recipeEditor.echoConflict':
    'Esta receta se editó en otro lugar mientras la editabas. Tu texto se conserva — al guardar podrás conservarlo como copia.',
  'recipeEditor.photoLandedRemote':
    'La foto llegó al servidor después de todo. Puedes eliminarla de la receta.',

  'units.g': 'g',
  'units.kg': 'kg',
  'units.ml': 'ml',
  'units.l': 'l',
  'units.tsp': 'cdta.',
  'units.tbsp': 'cda.',
  'units.unit': { one: 'unidad', other: 'unidades' },
  'units.cup': { one: 'taza', other: 'tazas' },
  'units.pinch': { one: 'pizca', other: 'pizcas' },

  'pieces.garlic': { one: 'diente', other: 'dientes' },
  'units.toTaste': 'al gusto',

  'ingredients.olive-oil': 'Aceite de oliva',
  'ingredients.rice': 'Arroz',
  'ingredients.chicken': 'Pollo',
  'ingredients.green-beans': 'Judías verdes',
  'ingredients.tomato': 'Tomate',
  'ingredients.tomate-frito': 'Tomate frito',
  'ingredients.tomate-seco': 'Tomate seco',
  'ingredients.saffron': 'Azafrán',
  'ingredients.chicken-stock': 'Caldo de pollo',
  'ingredients.salt': 'Sal',
  'ingredients.black-pepper': 'Pimienta negra',
  'ingredients.rice-noodles': 'Fideos de arroz',
  'ingredients.egg': 'Huevos',
  'ingredients.peanuts': 'Cacahuetes',
  'ingredients.lime': 'Lima',
  'ingredients.bean-sprouts': 'Brotes de soja',
  'ingredients.fish-sauce': 'Salsa de pescado',
  'ingredients.sugar': 'Azúcar',
  'ingredients.eggplant': 'Berenjena',
  'ingredients.zucchini': 'Calabacín',
  'ingredients.bell-pepper': 'Pimiento',
  'ingredients.onion': 'Cebolla',
  'ingredients.garlic': 'Ajo',
  'ingredients.potato': 'Patatas',
  'ingredients.chickpeas': 'Garbanzos',
  'ingredients.tahini': 'Tahini',
  'ingredients.lemon': 'Limón',
  'ingredients.cumin': 'Comino',
  'ingredients.water': 'Agua',
  'ingredients.avocado': 'Aguacate',
  'ingredients.cilantro': 'Cilantro',
  'ingredients.cucumber': 'Pepino',
  'ingredients.bread': 'Pan',
  'ingredients.vinegar': 'Vinagre',
  'ingredients.feta': 'Queso feta',
  'ingredients.black-olives': 'Aceitunas negras',
  'ingredients.oregano': 'Orégano',
  'ingredients.ladyfingers': 'Bizcochos de soletilla',
  'ingredients.mascarpone': 'Mascarpone',
  'ingredients.coffee': 'Café',
  'ingredients.cocoa': 'Cacao en polvo',
  'ingredients.flour': 'Harina',
  'ingredients.milk': 'Leche',
  'ingredients.butter': 'Mantequilla',
  'ingredients.baking-powder': 'Levadura química',

  'settings.title': 'Ajustes',
  'settings.about.title': 'Acerca de',
  'settings.about.version': 'Versión %{version}',
  'settings.about.credits': 'Créditos de imágenes',
  'settings.managePhotos.title': 'Gestionar fotos locales',
  'settings.managePhotos.intro':
    'Aquí se listan las copias de fotos migradas verificadas como eliminables con seguridad. ' +
    'Solo se examinan los archivos del almacenamiento de la app — tus fotos de la galería nunca se tocan.',
  'settings.managePhotos.loading': 'Verificando fotos…',
  'settings.managePhotos.error':
    'No se puede verificar el estado de las fotos ahora mismo. No se puede borrar nada — se conservan todos los archivos.',
  'settings.managePhotos.retry': 'Reintentar',
  'settings.managePhotos.empty': 'No hay copias de fotos verificadas que se puedan eliminar ahora.',
  'settings.managePhotos.total': 'Total recuperable',
  'settings.managePhotos.keptFooter': {
    one: '%{count} archivo conservado — no se puede verificar',
    other: '%{count} archivos conservados — no se pueden verificar',
  },
  'settings.managePhotos.deleteAction': {
    one: 'Eliminar %{count} copia',
    other: 'Eliminar %{count} copias',
  },
  'settings.managePhotos.confirm.title': '¿Eliminar las copias locales?',
  'settings.managePhotos.confirm.body':
    'Esto elimina las copias locales guardadas en la app. Cada foto remota se verificó como disponible ' +
    'al listarla, y cada archivo se vuelve a comprobar antes de borrarlo — lo que ya no se verifique se conserva. ' +
    'Esta acción no se puede deshacer.',
  'settings.managePhotos.confirm.confirm': {
    one: 'Eliminar %{count} copia',
    other: 'Eliminar %{count} copias',
  },
  'settings.managePhotos.result.done': {
    one: 'Se eliminó %{count} copia local. Su foto remota se verificó como disponible justo antes del borrado.',
    other:
      'Se eliminaron %{count} copias locales. Sus fotos remotas se verificaron como disponibles justo antes del borrado.',
  },
  'settings.managePhotos.result.partial':
    'Eliminadas %{deleted}; %{kept} conservadas por seguridad.',
  'settings.managePhotos.deleteError':
    'No se pudo completar el borrado. No hay nada confirmado como eliminado — la lista se derivó de nuevo.',
  'credits.title': 'Créditos de imágenes',
  'credits.recipes': 'Fotografías de recetas',
  'credits.ingredients': 'Fotografías de ingredientes',
  'credits.photoBy': 'Foto de %{artist}',
  'credits.source': 'Fuente',
  'credits.sourceOf': 'Fuente: %{title}',
  'credits.license': 'Licencia: %{license}',
  'credits.more': 'Detalles',
  'credits.less': 'Ocultar detalles',
  'credits.originalTitle': 'Obra original: %{title}',
  'credits.linkError': 'No se pudo abrir el enlace.',
  'credits.mod.croppedResized': 'Recortada y redimensionada',
  'credits.mod.resized': 'Redimensionada',
  'credits.mod.unmodified': 'Sin modificar',
  'credits.mod.other': 'Modificada a partir del original',
  'settings.developer.title': 'Desarrollo',
  'settings.developer.showcase': 'Vitrina del sistema de diseño',

  'auth.or': 'o',
  'auth.localDataNote':
    'Tus recetas se quedan en este dispositivo: iniciar sesión nunca las borra ni las sube.',
  'auth.connecting': 'Conectando: protegiendo tu sesión…',
  'auth.signIn.title': 'Iniciar sesión',
  'auth.signIn.submit': 'Iniciar sesión',
  'auth.signIn.submitting': 'Iniciando sesión…',
  'auth.register.title': 'Crear cuenta',
  'auth.register.submit': 'Crear cuenta',
  'auth.register.submitting': 'Creando cuenta…',
  'auth.register.haveAccount': 'Ya tengo una cuenta',
  'auth.field.displayName': 'Nombre visible',
  'auth.field.displayNamePlaceholder': 'Chef Ana',
  'auth.field.email': 'Correo electrónico',
  'auth.field.emailPlaceholder': 'tu@ejemplo.com',
  'auth.field.password': 'Contraseña',
  'auth.field.confirmPassword': 'Confirmar contraseña',
  'auth.field.reveal': 'Mostrar contraseña',
  'auth.field.conceal': 'Ocultar contraseña',
  'auth.error.invalidCredentials': 'Correo o contraseña incorrectos',
  'auth.error.emailTaken': 'Ya existe una cuenta con este correo',
  'auth.error.emailInvalid': 'Introduce un correo electrónico válido',
  'auth.error.passwordLength': 'La contraseña debe tener entre 10 y 128 caracteres',
  'auth.error.passwordMismatch': 'Las contraseñas no coinciden',
  'auth.error.displayNameInvalid': 'Introduce un nombre visible (máximo 80 caracteres)',
  'auth.error.rateLimited': 'Demasiados intentos. Inténtalo de nuevo en un momento.',
  'auth.error.rateLimitedIn': 'Demasiados intentos. Inténtalo de nuevo en %{seconds} s.',
  'auth.error.offline':
    'No se puede conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.',
  'auth.error.server': 'Algo salió mal por nuestra parte. Inténtalo más tarde.',
  'auth.error.storage':
    'No se pudo guardar tu sesión de forma segura en este dispositivo. Inténtalo de nuevo.',
  'auth.error.storageUncertain':
    'No pudimos confirmar que tu sesión se guardara de forma segura en este dispositivo.',

  'settings.account.title': 'Cuenta',
  'settings.account.guestHint':
    'Inicia sesión en tu cuenta de RecipMe. Las recetas y fotos se quedan en este dispositivo.',
  'settings.account.signInCta': 'Iniciar sesión / Crear cuenta',
  'settings.account.signOut': 'Cerrar sesión',
  'settings.account.offline': 'Sin conexión',
  'settings.account.offlineHint':
    'Sin conexión: tu sesión se conserva. Todo funciona sin conexión.',
  'settings.account.avatarLabel': 'Iniciales de la cuenta %{initials}',
  'settings.account.signOutDialog.title': '¿Cerrar sesión?',
  'settings.account.signOutDialog.body':
    'Tus recetas, fotos y favoritos se quedan en este dispositivo: cerrar sesión nunca los borra. Si no tienes conexión, la sesión del servidor puede seguir activa.',
  'settings.account.notice.expired': 'La sesión ha caducado.',
  'settings.account.notice.expiredBody':
    'Vuelve a iniciar sesión cuando quieras. Tus recetas están a salvo en este dispositivo.',
  'settings.account.notice.localOnly': 'Sesión cerrada en este dispositivo.',
  'settings.account.notice.localOnlyBody':
    'La sesión del servidor puede seguir activa. Tus recetas no se ven afectadas.',
  'settings.account.notice.incomplete': 'No se pudo terminar de cerrar la sesión.',
  'settings.account.notice.incompleteBody': 'Tus recetas locales no se ven afectadas.',
  'settings.account.notice.pending':
    'Aún quedan datos de inicio de sesión sin borrar en este dispositivo.',
  'settings.account.notice.pendingBody': 'Tus recetas locales no se ven afectadas.',
  'settings.account.retryCleanup': 'Reintentar la limpieza del cierre de sesión',
  'settings.account.retryPending': 'La limpieza aún no está completa. Puedes volver a intentarlo.',

  'settings.accountScreen.title': 'Cuenta',
  'settings.accountScreen.manage': 'Gestionar cuenta',
  'settings.accountScreen.profile.title': 'Perfil',
  'settings.accountScreen.profile.displayName': 'Nombre visible',
  'settings.accountScreen.profile.edit': 'Editar nombre',
  'settings.accountScreen.profile.save': 'Guardar',
  'settings.accountScreen.profile.saving': 'Guardando…',
  'settings.accountScreen.profile.saved': 'Guardado',
  'settings.accountScreen.profile.savedQualified':
    'Guardado — pero un cambio anterior sigue sin confirmar y podría sobrescribirlo.',
  'settings.accountScreen.profile.unconfirmed':
    'No se pudo confirmar el cambio — puede que aún se aplique. Compruébalo en un momento.',
  'settings.accountScreen.profile.blocked':
    'Un cambio anterior sigue sin confirmar. Compruébalo de nuevo o guarda de todas formas.',
  'settings.accountScreen.profile.checkAgain': 'Comprobar de nuevo',
  'settings.accountScreen.profile.saveAnyway': 'Guardar de todas formas',
  'settings.accountScreen.profile.error': 'No se pudo actualizar tu perfil. Inténtalo de nuevo.',
  'settings.accountScreen.profile.loadError': 'No se pudo cargar tu perfil.',
  'settings.accountScreen.profile.stale':
    'No se pudo confirmar el perfil más reciente — la información mostrada puede estar desactualizada.',
  'settings.accountScreen.profile.offline':
    'Estás sin conexión — los cambios de perfil necesitan conectividad.',
  'settings.accountScreen.sessions.title': 'Sesiones',
  'settings.accountScreen.sessions.error': 'No se pudieron cargar tus sesiones.',
  'settings.accountScreen.sessions.offline':
    'Estás sin conexión — las sesiones necesitan conectividad.',
  'settings.accountScreen.sessions.thisDevice': 'Este dispositivo',
  'settings.accountScreen.sessions.elsewhere': 'Sesión iniciada en otro dispositivo',
  'settings.accountScreen.sessions.started': 'Iniciada %{date}',
  'settings.accountScreen.sessions.lastActive': 'Última actividad %{date}',
  'settings.accountScreen.sessions.validUntil': 'Válida hasta %{date}',
  'settings.accountScreen.sessions.noOthers': 'No hay otras sesiones',
  'settings.accountScreen.sessions.refresh': 'Actualizar',
  'settings.accountScreen.sessions.revoke': 'Cerrar sesión',
  'settings.accountScreen.sessions.revokeConfirmTitle': '¿Cerrar sesión en este dispositivo?',
  'settings.accountScreen.sessions.revokeConfirmBody':
    'El otro dispositivo tendrá que iniciar sesión de nuevo. Este dispositivo no se ve afectado.',
  'settings.accountScreen.sessions.revoked': 'Esa sesión se cerró.',
  'settings.accountScreen.sessions.alreadyGone': 'Esa sesión ya estaba cerrada.',
  'settings.accountScreen.sessions.unconfirmed':
    'No se pudo confirmar — el cierre de sesión puede que aún se complete. Compruébalo en un momento.',
  'settings.accountScreen.sessions.revokeFailed':
    'No se pudo cerrar esa sesión. Inténtalo de nuevo.',
  'settings.accountScreen.sessions.signOutOthers': 'Cerrar sesión en otros dispositivos',
  'settings.accountScreen.sessions.signOutOthersTitle': '¿Cerrar sesión en otros dispositivos?',
  'settings.accountScreen.sessions.signOutOthersBody':
    'Los otros dispositivos tendrán que iniciar sesión de nuevo. Este dispositivo permanece conectado.',
  'settings.accountScreen.sessions.bulkSummary':
    '%{done} cerradas — %{pending} no se pudieron confirmar. Puedes reintentarlo.',
  'settings.accountScreen.sessions.rowLabel': '%{device}, %{detail}',

  'states.loading.title': 'Cargando',
  'states.empty.title': 'Aún no hay nada aquí',
  'states.error.title': 'Algo salió mal',
  'states.error.retry': 'Inténtalo de nuevo',

  'items.count': {
    one: '%{count} elemento',
    other: '%{count} elementos',
  },

  // ── Migration (Phase 4D.7) ─────────────────────────────────────────
  'migration.prompt.title': 'Sincronizar mis recetas',
  'migration.prompt.body': {
    one: 'Tienes %{count} receta guardada en este dispositivo. ¿Quieres sincronizarla con tu cuenta para no perderla nunca?',
    other:
      'Tienes %{count} recetas guardadas en este dispositivo. ¿Quieres sincronizarlas con tu cuenta para no perderlas nunca?',
  },
  'migration.prompt.syncNow': 'Sincronizar ahora',
  'migration.prompt.later': 'Decidir después',
  'migration.prompt.never': 'No preguntar de nuevo',
  'migration.prompt.neverConfirm.title': '¿No preguntar de nuevo?',
  'migration.prompt.neverConfirm.body':
    'Tus recetas se quedan solo en este dispositivo. Puedes reactivar este aviso cuando quieras desde Ajustes.',
  'migration.prompt.neverConfirm.confirm': 'No preguntar de nuevo',

  'migration.progress.title': 'Sincronización de recetas',
  'migration.progress.count': '%{done} de %{total}',
  'migration.progress.inProgress': 'Sincronizando tus recetas…',
  'migration.progress.paused': 'En pausa — reanuda para continuar',
  'migration.progress.resumeNeeded': 'Sincronización en pausa',
  'migration.progress.resumeNeededBody':
    'La migración se detuvo (la app se cerró o recargó). No se envía nada sin tu acción explícita.',
  'migration.progress.resume': 'Reanudar sincronización',
  'migration.progress.abortPending': 'Cancelando…',
  'migration.progress.aborted': 'Sincronización cancelada',
  'migration.progress.abortedBody':
    'Las recetas ya sincronizadas permanecen en tu cuenta. Las demás siguen en este dispositivo. Una sincronización cancelada no se puede reanudar.',
  'migration.progress.done': 'Sincronización completada',
  'migration.progress.doneBody': {
    one: '%{count} receta sincronizada con tu cuenta.',
    other: '%{count} recetas sincronizadas con tu cuenta.',
  },
  'migration.progress.cancel': 'Cancelar sincronización',
  'migration.progress.cancelConfirm.title': '¿Cancelar la sincronización?',
  'migration.progress.cancelConfirm.body':
    'Las recetas ya sincronizadas permanecen en tu cuenta. El resto se quedan en este dispositivo.',
  'migration.progress.cancelConfirm.confirm': 'Cancelar sincronización',

  'migration.entry.held': 'En espera',
  'migration.entry.uncertain': 'Incierta — verificando',
  'migration.entry.photos': 'Sincronizando fotos',
  'migration.entry.photosHeld': 'Las fotos no pudieron confirmarse',
  'migration.entry.review': 'Necesita revisión',
  'migration.entry.conflicted': 'En conflicto',
  'migration.entry.deferred': 'Aplazada',
  'migration.entry.done': 'Sincronizada',
  'migration.entry.untitled': 'Receta sin título',
  'migration.entry.reviewHint':
    'Tenías una edición más reciente — se conservó la copia local en este dispositivo.',
  'migration.entry.conflictedHint': 'Ya existe una versión diferente en tu cuenta.',
  'migration.entry.deferredHint': 'Aplazada — no se sincronizó en esta ejecución.',
  'migration.entry.heldHint':
    'No se pudo confirmar el resultado. Se resolverá cuando la sincronización continúe.',
  'migration.entry.finishWithoutPhotos': 'Finalizar sin fotos',
  'migration.entry.finishWithoutPhotosConfirm.title': '¿Finalizar sin fotos?',
  'migration.entry.finishWithoutPhotosConfirm.body':
    'La receta se sincroniza sin las fotos que no pudieron confirmarse. Los archivos de foto permanecen en este dispositivo.',
  'migration.entry.finishWithoutPhotosConfirm.confirm': 'Finalizar sin fotos',

  'migration.section.attention': 'Necesita tu atención',
  'migration.actError': 'No se pudo completar la acción. Inténtalo de nuevo.',

  'migration.pendingCreates.title': {
    one: '%{count} receta esperando sincronizarse',
    other: '%{count} recetas esperando sincronizarse',
  },
  'migration.pendingCreates.uncertain':
    'No se pudo confirmar el guardado — se resuelve automáticamente cuando vuelva la conexión.',
  'migration.pendingCreates.held': 'Esperando a que la sincronización continúe.',
  'migration.pendingCreates.conflicted': 'Ya existe una receta con este contenido en tu cuenta.',
  'migration.pendingCreates.corrupt':
    'Los datos guardados no pudieron verificarse — no se enviarán.',
  'migration.pendingCreates.unresolvedAttribution':
    'Existe una receta con esta identidad en el servidor, pero no puede confirmarse como tuya — sus fotos no se subirán hasta que la confirmación se resuelva. Reintenta la confirmación o descarta la copia local.',
  'migration.pendingCreates.retryConfirm': 'Reintentar confirmación',
  'migration.pendingCreates.discard': 'Descartar',
  'migration.pendingCreates.discardConfirm.title': '¿Descartar esta receta pendiente?',
  'migration.pendingCreates.discardConfirm.body':
    'Esto solo elimina la copia local. Si el guardado ya llegó al servidor, puede aparecer en tu cuenta más tarde.',
  'migration.pendingCreates.discardConfirm.confirm': 'Descartar',
  'migration.pendingCreates.untitled': 'Receta sin título',

  'migration.settings.title': 'Sincronización de recetas',
  'migration.settings.status.none': 'Aún no se ha ejecutado ninguna sincronización.',
  'migration.settings.status.running': 'Sincronización en curso — %{done} de %{total}.',
  'migration.settings.status.paused': 'En pausa — reanuda para continuar.',
  'migration.settings.status.aborted':
    'Cancelada — las recetas sin terminar se conservan en este dispositivo.',
  'migration.settings.status.done': 'Completada — %{done} de %{total} sincronizadas.',
  'migration.settings.status.neverAsk': 'El aviso de sincronización está desactivado.',
  'migration.settings.startNow': 'Sincronizar ahora',
  'migration.settings.blockedByUnresolved':
    'Una sincronización anterior dejó %{count} receta(s) pendientes de revisión — resuélvelas abajo antes de iniciar un nuevo lote.',
  'migration.settings.resume': 'Reanudar sincronización',
  'migration.settings.cancel': 'Cancelar sincronización',
  'migration.settings.reEnable': 'Reactivar aviso de sincronización',
  'migration.settings.reviewHint': {
    one: '%{count} receta necesita revisión — se conservó una edición local más reciente en este dispositivo.',
    other:
      '%{count} recetas necesitan revisión — se conservaron ediciones locales más recientes en este dispositivo.',
  },
  'migration.settings.loading': 'Cargando el estado de sincronización…',
  'migration.settings.error': 'No se pudo leer el estado de sincronización.',

  'migration.review.badge': 'Copia local conservada',
  'migration.review.detail':
    'Editaste esta receta mientras se sincronizaba — se conservó esta copia local más reciente.',

  'recipeEditor.saveAsCopy': 'Guardar como copia',
  'recipeEditor.saveConflict':
    'Esta receta cambió desde que empezaste a editar — tu versión no pudo reemplazarla.',
  'recipeEditor.saveConflictHint': 'Puedes guardar tus cambios como una copia nueva.',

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
