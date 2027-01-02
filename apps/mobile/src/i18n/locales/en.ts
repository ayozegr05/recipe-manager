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
  'common.close': 'Close',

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
  'recipes.noResults.body': 'Try a different search or adjust the filters.',
  'recipes.minutes': '%{count} min',
  'recipes.filters.favorites': 'Favorites',
  'recipes.filters.sortBy': 'Sort by',
  'recipes.filters.sort.accessible': 'Sort: %{sort}',
  'recipes.filters.sort.recent': 'Most recent',
  'recipes.filters.sort.title': 'Alphabetical',
  'recipes.filters.sort.time': 'Shortest time',
  'recipes.filters.advanced': 'Filters',
  'recipes.filters.advancedCount': 'Filters (%{count})',
  'recipes.filters.difficulty': 'Difficulty',
  'recipes.filters.maxTime': 'Maximum total time',
  'recipes.filters.time.upTo': 'Up to %{count} min',
  'recipes.filters.clear': 'Clear filters',
  'recipes.filters.done': 'Done',
  'recipes.filters.dismiss': 'Close',

  'categories.all': 'All',
  'categories.title': 'Categories',
  'categories.mains': 'Mains',
  'categories.tapas': 'Tapas & dips',
  'categories.soups-salads': 'Soups & salads',
  'categories.desserts': 'Desserts',
  'categories.unknown': 'Unknown category',
  'categories.customBadge': 'Custom',

  // Phase 5.1c — custom-category management (create/rename/delete).
  'categories.manage.createCta': 'New category',
  'categories.manage.createTitle': 'New category',
  'categories.manage.renameTitle': 'Rename category',
  'categories.manage.nameLabel': 'Category name',
  'categories.manage.namePlaceholder': 'e.g. Sunday roasts',
  'categories.manage.create': 'Create category',
  'categories.manage.save': 'Save',
  'categories.manage.renameA11y': 'Rename %{name}',
  'categories.manage.deleteA11y': 'Delete %{name}',
  'categories.manage.limitReached':
    'You have reached the limit of %{count} custom categories. Delete one to create another.',
  'categories.manage.errorRequired': 'Enter a category name',
  'categories.manage.errorTooLong': 'Use at most 40 characters',
  'categories.manage.errorDuplicate': 'You already have a category with this name',
  'categories.manage.errorLimit':
    'Custom category limit reached — delete one before creating another',
  'categories.manage.errorUncertain':
    'We could not confirm the change — it may already be applied. Check your categories before trying again.',
  'categories.manage.errorFailed': 'The change could not be completed — try again',
  'categories.manage.errorNotFound': 'This category no longer exists',
  'categories.manage.errorUpgrade': 'Update RecipMe on this device to manage categories',
  'categories.manage.errorConcurrent':
    'This category was being changed at the same time — try again',
  'categories.manage.deleteTitle': 'Delete category',
  'categories.manage.deleteBody': {
    one: '%{count} recipe in “%{name}” will move to the category you choose. This cannot be undone.',
    other:
      '%{count} recipes in “%{name}” will move to the category you choose. This cannot be undone.',
  },
  'categories.manage.deleteEmptyBody':
    '“%{name}” has no recipes on this device. You still need to choose a destination — any recipes that appear when syncing will move there. The category will be deleted permanently.',
  'categories.manage.reassignLabel': 'Move recipes to',
  'categories.manage.reassignPlaceholder': 'Choose a category',
  'categories.manage.errorReassignRequired': 'Choose where the recipes will go',
  'categories.manage.errorReassignInvalid': 'Choose a different destination category',
  'categories.manage.errorTargetGone':
    'The destination category no longer exists — choose another one',
  'categories.manage.deleteConfirm': 'Delete permanently',

  'favorites.title': 'Favorites',
  'favorites.empty.title': 'No favorites yet',
  'favorites.empty.body': 'Tap the heart on any recipe to keep it here.',
  'favorites.add': 'Save to favorites',
  'favorites.remove': 'Remove from favorites',
  // Phase 5.2 — typed toggle rejections: each copy names its real
  // cause and never claims another's (§3.6 — never inferred).
  'favorites.rejected.sync-remote-failed':
    "Can't change favorites right now — your recipes couldn't be verified against the server when the app started. Reconnect and refresh, then try again. Nothing was changed.",
  'favorites.rejected.local-storage-error':
    "Can't change favorites right now — this device couldn't read its stored data. Nothing was changed.",
  'favorites.rejected.local-persist-error':
    "Can't change favorites right now — the server was reached, but the data couldn't be stored on this device. Nothing was changed.",
  'favorites.rejected.corrupt':
    "Can't change favorites right now — the data stored on this device is unreadable. Nothing was changed.",
  'favorites.rejected.timeout':
    "Can't change favorites right now — this device took too long to read its stored data. Nothing was changed.",
  'favorites.rejected.stale-owner':
    "Can't change favorites right now — the session changed while syncing. Try again. Nothing was changed.",
  'favorites.rejected.unknown':
    "Can't change favorites right now — nothing was changed. Try again later.",
  'favorites.rejected.device-save-failed':
    "The favorite couldn't be saved on this device — nothing was changed.",
  'favorites.rejected.dismiss': 'Dismiss',

  'add.title': 'Add recipe',
  'add.body':
    'Create a recipe manually or import one from social media — available in a later phase.',

  'recipeDetail.title': 'Recipe details',
  'recipeDetail.notFound': 'Recipe not found',
  'recipeDetail.servings': 'Servings',
  'recipeDetail.decreaseServing': 'Reduce servings',
  'recipeDetail.increaseServing': 'Add servings',
  'recipeDetail.prep': 'Prep',
  'recipeDetail.cook': 'Cook',
  'recipeDetail.total': 'Total',
  'recipeDetail.difficultyLabel': 'Difficulty',
  'recipeDetail.difficulty.easy': 'Easy',
  'recipeDetail.difficulty.medium': 'Medium',
  'recipeDetail.difficulty.hard': 'Hard',
  'recipeDetail.ingredients': 'Ingredients',
  'recipeDetail.steps': 'Preparation',
  'recipeDetail.stepsHint': 'Tap each step to mark it as completed',
  'recipeDetail.progress': '%{done} of %{total}',
  'recipeDetail.reset': 'Reset',
  'recipeDetail.allDone': 'All steps complete — enjoy your meal!',
  'recipeDetail.markPrepared': 'Mark prepared',
  'recipeDetail.unmarkPrepared': 'Unmark prepared',
  'recipeDetail.stepCheck': 'Mark step done',
  'recipeDetail.stepUncheck': 'Unmark step',
  'recipeDetail.stepLabel': 'Step %{n}',
  'recipeDetail.photoPosition': 'Photo %{current} of %{total}',
  'recipeDetail.menu': 'Recipe options',
  'recipeDetail.delete': 'Delete recipe',
  'recipeDetail.deleting': 'Deleting…',
  'recipeDetail.deleteTitle': 'Delete this recipe?',
  'recipeDetail.deleteBody':
    'The recipe will be permanently removed. This action cannot be undone.',
  'recipeDetail.deleteError': 'The recipe could not be deleted — try again.',
  'recipeDetail.pending.title': 'A previous change could not be confirmed',
  'recipeDetail.pending.body':
    'The last edit or delete of this recipe was left unverified. You can retry it with the original revision or discard it.',
  'recipeDetail.pending.noIntent':
    'The pending change was not persisted on this device, so it cannot be retried. You can discard the block or wait for the next sync.',
  'recipeDetail.pending.retry': 'Retry',
  'recipeDetail.pending.retrying': 'Retrying…',
  'recipeDetail.pending.discard': 'Discard',
  'recipeDetail.pending.discardWarning':
    'Discarding only unblocks this recipe on this device — it cancels nothing on the server. If the change did land, it will appear on the next sync.',
  'recipeDetail.pending.discardConfirm': 'Discard anyway',

  'add.create': 'Create manually',
  'add.importLink': 'Import from a link',
  'add.importText': 'Import from text',
  'add.chooseAction': 'What would you like to do?',

  'recipeEditor.title': 'New recipe',
  'recipeEditor.editTitle': 'Edit recipe',
  'recipeEditor.edit': 'Edit recipe',
  'recipeEditor.previewTitle': 'Preview',
  'recipeEditor.preview': 'Preview',
  'recipeEditor.save': 'Save',
  'recipeEditor.saving': 'Saving…',
  'recipeEditor.saved': 'Recipe saved',
  'recipeEditor.saveError': 'The recipe could not be saved. Your changes are kept — try again.',
  'recipeEditor.saveBlocked':
    'The previous save could not be verified. Your changes stay in this form while the app remains open — closing or restarting it may lose them.',
  'recipeEditor.stepCount': 'Step %{current} of %{total}',
  'recipeEditor.step.general': 'General',
  'recipeEditor.step.ingredients': 'Ingredients',
  'recipeEditor.step.steps': 'Preparation',
  'recipeEditor.next': 'Next',
  'recipeEditor.back': 'Back',
  'recipeEditor.discard.title': 'Discard changes?',
  'recipeEditor.discard.body': 'You have unsaved changes that will be lost.',
  'recipeEditor.discard.confirm': 'Discard',
  'recipeEditor.discard.keep': 'Keep editing',
  'recipeEditor.photos': 'Photos',
  'recipeEditor.photosCount': '%{count} of %{max} photos',
  'recipeEditor.source.title': 'Add photo',
  'recipeEditor.source.gallery': 'Gallery',
  'recipeEditor.source.camera': 'Camera',
  'recipeEditor.addPhotosHint': 'Up to %{max} images per recipe',
  'recipeEditor.photoDenied': 'Permission denied — enable it in system settings to add photos.',
  'recipeEditor.photoError': 'The photo could not be added — try again.',
  'recipeEditor.setCover': 'Set as cover',
  'recipeEditor.isCover': 'Cover photo',
  'recipeEditor.removePhoto': 'Remove photo',
  'recipeEditor.moveLeft': 'Move photo earlier',
  'recipeEditor.moveRight': 'Move photo later',
  'recipeEditor.field.title': 'Name',
  'recipeEditor.field.description': 'Description',
  'recipeEditor.field.category': 'Category',
  'recipeEditor.field.servings': 'Servings',
  'recipeEditor.field.prep': 'Prep',
  'recipeEditor.field.cook': 'Cook',
  'recipeEditor.minShort': 'min',
  'recipeEditor.field.total': 'Total time',
  'recipeEditor.field.difficulty': 'Difficulty',
  'recipeEditor.addIngredient': 'Add ingredient',
  'recipeEditor.searchIngredient': 'Search ingredients…',
  'recipeEditor.customIngredient': 'Custom ingredient',
  'recipeEditor.customName': 'Name (e.g. tamarind)',
  'recipeEditor.quantity': 'Quantity',
  'recipeEditor.unit': 'Unit',
  'recipeEditor.toTaste': 'To taste',
  'recipeEditor.note': 'Preparation note',
  'recipeEditor.placeholder.title': 'Enter a name',
  'recipeEditor.placeholder.description': 'Describe your recipe...',
  'recipeEditor.placeholder.note': 'E.g. Finely chopped...',
  'recipeEditor.placeholder.quantity': 'Enter a quantity',
  'recipeEditor.toTasteHint': 'No quantity needed',
  'recipeEditor.noResults': 'No ingredients match your search',
  'recipeEditor.editIngredient': 'Edit ingredient',
  'recipeEditor.removeIngredient': 'Remove ingredient',
  'recipeEditor.reorder': 'Reorder',
  'recipeEditor.duplicate.title': 'Duplicate ingredient',
  'recipeEditor.duplicate.body':
    "You've already added %{name} to this recipe (%{existing}). What would you like to do?",
  'recipeEditor.duplicate.bodyUnit':
    "You've already added %{name} to this recipe in a different unit (%{existing}).",
  'recipeEditor.duplicate.toTasteBody': "You've already added %{name} to taste to this recipe.",
  'recipeEditor.duplicate.sum': 'Add amounts together',
  'recipeEditor.duplicate.separate': 'Add as a separate item',
  'recipeEditor.duplicate.ok': 'Got it',
  'recipeEditor.dragHandleHint':
    'Press and hold to drag, or use the actions menu to move up or down',
  'recipeEditor.moveUp': 'Move up',
  'recipeEditor.moveDown': 'Move down',
  'recipeEditor.movedTo': 'Moved to position %{n} of %{total}',
  'recipeEditor.addStep': 'Add step',
  'recipeEditor.stepPlaceholder': 'Describe the step…',
  'recipeEditor.stepLabel': 'Step %{n}',
  'recipeEditor.removeStep': 'Remove step',
  'recipeEditor.dragHint': 'Press and hold the grip, then drag to reorder',
  'recipeEditor.errors.titleRequired': 'A name is required',
  'recipeEditor.errors.categoryRequired': 'Choose a category',
  'recipeEditor.errors.categoryUnresolved':
    'This category is no longer available — pick a valid one',
  'recipeEditor.errors.difficultyRequired': 'Choose a difficulty',
  'recipeEditor.errors.servingsInvalid': 'Servings must be between %{min} and %{max}',
  'recipeEditor.errors.prepInvalid': 'Enter a valid preparation time',
  'recipeEditor.errors.cookInvalid': 'Enter a valid cooking time or leave it empty',
  'recipeEditor.errors.photosLimit': 'Up to %{max} photos',
  'recipeEditor.errors.ingredientsRequired': 'Add at least one ingredient',
  'recipeEditor.errors.ingredientEntryInvalid': 'Review the ingredient quantities and names',
  'recipeEditor.errors.ingredientNameInvalid': 'Choose a catalog ingredient or enter a name',
  'recipeEditor.errors.ingredientQuantityInvalid':
    'Enter a positive quantity and unit, or mark as to taste',
  'recipeEditor.errors.quantityInvalid': 'Enter a positive quantity (e.g. 200, 1.5, ½, 1/2)',
  'recipeEditor.errors.stepsRequired': 'Add at least one step',
  'recipeEditor.errors.stepEmpty': 'Steps cannot be empty',
  'recipeEditor.errors.nameRequired': 'Enter a name',
  'recipeEditor.errors.stepPending': 'Fill in or delete the empty step first',
  'recipeEditor.searchTitle': 'Find ingredient',
  'recipeEditor.backToCatalog': 'Back to the list',
  'recipeEditor.addPhotos': 'Add photos',
  'recipeEditor.replacePhoto': 'Replace photo',
  'recipeEditor.pickCategory': 'Choose a category',
  'recipeEditor.pickUnit': 'Select a unit',

  // ── Phase 4F.2 — synced-recipe photo operations ──
  // D1: photo ops are immediate, independent of the editor's Save —
  // discarding text edits never reverts photo changes already applied.
  'recipeEditor.photosImmediateHint':
    'Photos are uploaded or removed right away — discarding your text edits will not undo photo changes already applied.',
  // Op lifecycle states (overlays + accessibility labels).
  'recipeEditor.photoState.queued': 'Photo queued for upload',
  'recipeEditor.photoState.uploading': 'Uploading photo',
  'recipeEditor.photoState.confirming': 'Confirming photo',
  'recipeEditor.photoState.error': 'The photo operation could not be completed',
  'recipeEditor.photoState.held': 'Photo paused',
  'recipeEditor.photoState.cancelled': 'Upload cancelled',
  'recipeEditor.photoState.recovery': 'Photo pending review',
  'recipeEditor.photoState.deleting': 'Removing photo',
  // Actions on a photo operation.
  'recipeEditor.photoOp.retry': 'Retry',
  'recipeEditor.photoOp.discard': 'Discard',
  'recipeEditor.photoOp.cancel': 'Cancel upload',
  'recipeEditor.photoOp.resume': 'Resume',
  // P2.1 — chain HELD after a foreign write: resolution is explicit.
  'recipeEditor.photoChainHeld': 'These photos are paused because the recipe changed elsewhere.',
  'recipeEditor.photoChainHeldRetry': 'Retry',
  'recipeEditor.photoChainHeldDiscard': 'Discard',
  // P2.4 — cancelled op visible after restart: never auto-resumed.
  'recipeEditor.photoCancelled': 'Upload cancelled — it will not resume on its own.',
  // P2.4/§3.5 — recovery-pending after a restart: explicit authorization.
  'recipeEditor.photoRecovery': 'These photos were left pending when the app closed.',
  'recipeEditor.photoRecoveryResume': 'Resume',
  'recipeEditor.photoRecoveryHint': 'Resuming continues all pending photo uploads.',
  'recipeEditor.photoRecoveryCappedHint':
    'These uploads already used all available attempts. Discard them to keep editing; the original files stay on this device.',
  // D3 — remote deletion never touches the device copy.
  'recipeEditor.photoRemoveConfirmTitle': 'Remove photo?',
  'recipeEditor.photoRemoveConfirmBody':
    'The photo is removed from the synced recipe on the server. Any copy stored on this device is kept.',
  'recipeEditor.photoRemoveConfirmAction': 'Remove',
  // D5 — capacity counts confirmed + in-flight + uncertain.
  'recipeEditor.photoLimitHint': 'You have reached the limit of 3 photos.',
  // P1.3 — external text edit detected in an echo: rebase vetoed.
  'recipeEditor.echoConflict':
    'This recipe was edited elsewhere while you were editing. Your text is preserved — saving now will offer to keep it as a copy.',
  // A remote photo discarded locally still landed server-side (P2.4).
  'recipeEditor.photoLandedRemote':
    'The photo reached the server after all. You can remove it from the recipe.',

  'units.g': 'g',
  'units.kg': 'kg',
  'units.ml': 'ml',
  'units.l': 'l',
  'units.tsp': 'tsp',
  'units.tbsp': 'tbsp',
  'units.unit': { one: 'unit', other: 'units' },
  'units.cup': { one: 'cup', other: 'cups' },
  'units.pinch': { one: 'pinch', other: 'pinches' },

  'pieces.garlic': { one: 'clove', other: 'cloves' },
  'units.toTaste': 'to taste',

  'ingredients.olive-oil': 'Olive oil',
  'ingredients.rice': 'Rice',
  'ingredients.chicken': 'Chicken',
  'ingredients.green-beans': 'Green beans',
  'ingredients.tomato': 'Tomato',
  'ingredients.tomate-frito': 'Fried tomato',
  'ingredients.tomate-seco': 'Dried tomato',
  'ingredients.saffron': 'Saffron',
  'ingredients.chicken-stock': 'Chicken stock',
  'ingredients.salt': 'Salt',
  'ingredients.black-pepper': 'Black pepper',
  'ingredients.rice-noodles': 'Rice noodles',
  'ingredients.egg': 'Eggs',
  'ingredients.peanuts': 'Peanuts',
  'ingredients.lime': 'Lime',
  'ingredients.bean-sprouts': 'Bean sprouts',
  'ingredients.fish-sauce': 'Fish sauce',
  'ingredients.sugar': 'Sugar',
  'ingredients.eggplant': 'Eggplant',
  'ingredients.zucchini': 'Zucchini',
  'ingredients.bell-pepper': 'Bell pepper',
  'ingredients.onion': 'Onion',
  'ingredients.garlic': 'Garlic',
  'ingredients.potato': 'Potatoes',
  'ingredients.chickpeas': 'Chickpeas',
  'ingredients.tahini': 'Tahini',
  'ingredients.lemon': 'Lemon',
  'ingredients.cumin': 'Cumin',
  'ingredients.water': 'Water',
  'ingredients.avocado': 'Avocado',
  'ingredients.cilantro': 'Cilantro',
  'ingredients.cucumber': 'Cucumber',
  'ingredients.bread': 'Bread',
  'ingredients.vinegar': 'Vinegar',
  'ingredients.feta': 'Feta cheese',
  'ingredients.black-olives': 'Black olives',
  'ingredients.oregano': 'Oregano',
  'ingredients.ladyfingers': 'Ladyfingers',
  'ingredients.mascarpone': 'Mascarpone',
  'ingredients.coffee': 'Coffee',
  'ingredients.cocoa': 'Cocoa powder',
  'ingredients.flour': 'Flour',
  'ingredients.milk': 'Milk',
  'ingredients.butter': 'Butter',
  'ingredients.baking-powder': 'Baking powder',

  'settings.title': 'Settings',
  'settings.about.title': 'About',
  'settings.about.version': 'Version %{version}',
  'settings.about.credits': 'Image credits',
  'settings.managePhotos.title': 'Manage local photos',
  'settings.managePhotos.intro':
    'Migrated photo copies verified as safely removable are listed here. ' +
    'Only files inside the app storage are ever scanned — your gallery photos are never touched.',
  'settings.managePhotos.loading': 'Verifying photos…',
  'settings.managePhotos.error':
    'The photo state cannot be verified right now. Nothing can be deleted — every file is kept.',
  'settings.managePhotos.retry': 'Retry',
  'settings.managePhotos.empty': 'No verified photo copies can be removed right now.',
  'settings.managePhotos.total': 'Total reclaimable',
  'settings.managePhotos.keptFooter': {
    one: '%{count} file kept — cannot verify',
    other: '%{count} files kept — cannot verify',
  },
  'settings.managePhotos.deleteAction': {
    one: 'Delete %{count} copy',
    other: 'Delete %{count} copies',
  },
  'settings.managePhotos.confirm.title': 'Delete local copies?',
  'settings.managePhotos.confirm.body':
    'This deletes the local copies stored in the app. Each remote photo was verified as available ' +
    'when listed, and every file is checked again before deletion — anything that no longer ' +
    'verifies is kept. This action cannot be undone.',
  'settings.managePhotos.confirm.confirm': {
    one: 'Delete %{count} copy',
    other: 'Delete %{count} copies',
  },
  'settings.managePhotos.result.done': {
    one: 'Deleted %{count} local copy. Its remote photo was verified as available just before deletion.',
    other:
      'Deleted %{count} local copies. Their remote photos were verified as available just before deletion.',
  },
  'settings.managePhotos.result.partial': 'Deleted %{deleted}; %{kept} kept for safety.',
  'settings.managePhotos.deleteError':
    'The deletion could not be completed. Nothing is confirmed deleted — the list was derived again.',

  'credits.title': 'Image credits',
  'credits.recipes': 'Recipe photos',
  'credits.ingredients': 'Ingredient photos',
  'credits.photoBy': 'Photo by %{artist}',
  'credits.source': 'Source',
  'credits.sourceOf': 'Source: %{title}',
  'credits.license': 'License: %{license}',
  'credits.more': 'Details',
  'credits.less': 'Hide details',
  'credits.originalTitle': 'Original work: %{title}',
  'credits.linkError': 'The link could not be opened.',
  'credits.mod.croppedResized': 'Cropped and resized',
  'credits.mod.resized': 'Resized',
  'credits.mod.unmodified': 'Unmodified',
  'credits.mod.other': 'Modified from the original',
  'settings.developer.title': 'Developer',
  'settings.developer.showcase': 'Design system showcase',

  'auth.or': 'or',
  'auth.localDataNote':
    'Your recipes stay on this device — signing in never deletes or uploads them.',
  'auth.connecting': 'Connecting — securing your session…',
  'auth.signIn.title': 'Sign in',
  'auth.signIn.submit': 'Sign in',
  'auth.signIn.submitting': 'Signing in…',
  'auth.register.title': 'Create account',
  'auth.register.submit': 'Create account',
  'auth.register.submitting': 'Creating account…',
  'auth.register.haveAccount': 'I already have an account',
  'auth.field.displayName': 'Display name',
  'auth.field.displayNamePlaceholder': 'Chef Ana',
  'auth.field.email': 'Email',
  'auth.field.emailPlaceholder': 'you@example.com',
  'auth.field.password': 'Password',
  'auth.field.confirmPassword': 'Confirm password',
  'auth.field.reveal': 'Show password',
  'auth.field.conceal': 'Hide password',
  'auth.error.invalidCredentials': 'Incorrect email or password',
  'auth.error.emailTaken': 'An account with this email already exists',
  'auth.error.emailInvalid': 'Enter a valid email address',
  'auth.error.passwordLength': 'Password must be between 10 and 128 characters',
  'auth.error.passwordMismatch': "Passwords don't match",
  'auth.error.displayNameInvalid': 'Enter a display name (up to 80 characters)',
  'auth.error.rateLimited': 'Too many attempts. Try again in a moment.',
  'auth.error.rateLimitedIn': 'Too many attempts. Try again in %{seconds} s.',
  'auth.error.offline': "Can't reach the server. Check your connection and try again.",
  'auth.error.server': 'Something went wrong on our side. Try again later.',
  'auth.error.storage': "Couldn't save your session securely on this device. Please try again.",
  'auth.error.storageUncertain':
    "We couldn't confirm that your session was saved securely on this device.",

  'settings.account.title': 'Account',
  'settings.account.guestHint':
    'Sign in to your RecipMe account. Recipes and photos stay on this device.',
  'settings.account.signInCta': 'Sign in / Create account',
  'settings.account.signOut': 'Sign out',
  'settings.account.offline': 'Offline',
  'settings.account.offlineHint': 'No connection — your session is kept. Everything works offline.',
  'settings.account.avatarLabel': 'Account initials %{initials}',
  'settings.account.signOutDialog.title': 'Sign out?',
  'settings.account.signOutDialog.body':
    "Your recipes, photos and favorites stay on this device — signing out never deletes them. If you're offline, the server session may remain active.",
  'settings.account.notice.expired': 'Session expired.',
  'settings.account.notice.expiredBody':
    "Sign in again when you're ready. Your recipes are safe on this device.",
  'settings.account.notice.localOnly': 'Signed out on this device.',
  'settings.account.notice.localOnlyBody':
    'The server session may remain active. Your recipes are unaffected.',
  'settings.account.notice.incomplete': "Couldn't finish signing out.",
  'settings.account.notice.incompleteBody': 'Your local recipes are unaffected.',
  'settings.account.notice.pending': 'Some sign-in data on this device is not cleared yet.',
  'settings.account.notice.pendingBody': 'Your local recipes are unaffected.',
  'settings.account.retryCleanup': 'Retry sign-out cleanup',
  'settings.account.retryPending': "Cleanup isn't complete yet. You can try again.",

  'settings.accountScreen.title': 'Account',
  'settings.accountScreen.manage': 'Manage account',
  'settings.accountScreen.profile.title': 'Profile',
  'settings.accountScreen.profile.displayName': 'Display name',
  'settings.accountScreen.profile.edit': 'Edit name',
  'settings.accountScreen.profile.save': 'Save',
  'settings.accountScreen.profile.saving': 'Saving…',
  'settings.accountScreen.profile.saved': 'Saved',
  'settings.accountScreen.profile.savedQualified':
    'Saved — but an earlier change is still unconfirmed and may overwrite it.',
  'settings.accountScreen.profile.unconfirmed':
    "Couldn't confirm your change — it may still apply. Check again in a moment.",
  'settings.accountScreen.profile.blocked':
    'A previous change is still unconfirmed. Check again or save anyway.',
  'settings.accountScreen.profile.checkAgain': 'Check again',
  'settings.accountScreen.profile.saveAnyway': 'Save anyway',
  'settings.accountScreen.profile.error': "Couldn't update your profile. Try again.",
  'settings.accountScreen.profile.loadError': "Couldn't load your profile.",
  'settings.accountScreen.profile.stale':
    "Couldn't confirm the latest profile — shown info may be out of date.",
  'settings.accountScreen.profile.offline': "You're offline — profile changes need connectivity.",
  'settings.accountScreen.sessions.title': 'Sessions',
  'settings.accountScreen.sessions.error': "Couldn't load your sessions.",
  'settings.accountScreen.sessions.offline': "You're offline — sessions need connectivity.",
  'settings.accountScreen.sessions.thisDevice': 'This device',
  'settings.accountScreen.sessions.elsewhere': 'Signed in elsewhere',
  'settings.accountScreen.sessions.started': 'Started %{date}',
  'settings.accountScreen.sessions.lastActive': 'Last active %{date}',
  'settings.accountScreen.sessions.validUntil': 'Valid until %{date}',
  'settings.accountScreen.sessions.noOthers': 'No other sessions',
  'settings.accountScreen.sessions.refresh': 'Refresh',
  'settings.accountScreen.sessions.revoke': 'Sign out',
  'settings.accountScreen.sessions.revokeConfirmTitle': 'Sign out this device?',
  'settings.accountScreen.sessions.revokeConfirmBody':
    'The other device will need to sign in again. This device is unaffected.',
  'settings.accountScreen.sessions.revoked': 'That session was signed out.',
  'settings.accountScreen.sessions.alreadyGone': 'That session was already signed out.',
  'settings.accountScreen.sessions.unconfirmed':
    "Couldn't confirm — the sign-out may still complete. Check again in a moment.",
  'settings.accountScreen.sessions.revokeFailed': "Couldn't sign out that session. Try again.",
  'settings.accountScreen.sessions.signOutOthers': 'Sign out other devices',
  'settings.accountScreen.sessions.signOutOthersTitle': 'Sign out other devices?',
  'settings.accountScreen.sessions.signOutOthersBody':
    'Other devices will need to sign in again. This device stays signed in.',
  'settings.accountScreen.sessions.bulkSummary':
    '%{done} signed out — %{pending} could not be confirmed. You can retry.',
  'settings.accountScreen.sessions.rowLabel': '%{device}, %{detail}',

  'states.loading.title': 'Loading',
  'states.empty.title': 'Nothing here yet',
  'states.error.title': 'Something went wrong',
  'states.error.retry': 'Try again',

  'items.count': {
    one: '%{count} item',
    other: '%{count} items',
  },

  // ── Migration (Phase 4D.7) ─────────────────────────────────────────
  'migration.prompt.title': 'Sync my recipes',
  'migration.prompt.body': {
    one: 'You have %{count} recipe saved on this device. Sync it to your account so you never lose it?',
    other:
      'You have %{count} recipes saved on this device. Sync them to your account so you never lose them?',
  },
  'migration.prompt.syncNow': 'Sync now',
  'migration.prompt.later': 'Decide later',
  'migration.prompt.never': "Don't ask again",
  'migration.prompt.neverConfirm.title': "Don't ask again?",
  'migration.prompt.neverConfirm.body':
    'Your recipes stay only on this device. You can re-enable this prompt anytime from Settings.',
  'migration.prompt.neverConfirm.confirm': "Don't ask again",

  'migration.progress.title': 'Recipe synchronization',
  'migration.progress.count': '%{done} of %{total}',
  'migration.progress.inProgress': 'Syncing your recipes…',
  'migration.progress.paused': 'Paused — resume to continue',
  'migration.progress.resumeNeeded': 'Synchronization paused',
  'migration.progress.resumeNeededBody':
    'The migration stopped (the app was closed or reloaded). Nothing is sent without your explicit action.',
  'migration.progress.resume': 'Resume synchronization',
  'migration.progress.abortPending': 'Cancelling…',
  'migration.progress.aborted': 'Synchronization cancelled',
  'migration.progress.abortedBody':
    'Recipes already synced stay in your account. The rest remain on this device. A cancelled synchronization cannot be resumed.',
  'migration.progress.done': 'Synchronization complete',
  'migration.progress.doneBody': {
    one: '%{count} recipe synced to your account.',
    other: '%{count} recipes synced to your account.',
  },
  'migration.progress.cancel': 'Cancel synchronization',
  'migration.progress.cancelConfirm.title': 'Cancel synchronization?',
  'migration.progress.cancelConfirm.body':
    'Recipes already synced stay in your account. The rest stay on this device.',
  'migration.progress.cancelConfirm.confirm': 'Cancel synchronization',

  'migration.entry.held': 'Waiting',
  'migration.entry.uncertain': 'Uncertain — verifying',
  'migration.entry.photos': 'Syncing photos',
  'migration.entry.photosHeld': 'Photos could not be confirmed',
  'migration.entry.review': 'Needs review',
  'migration.entry.conflicted': 'Conflicted',
  'migration.entry.deferred': 'Deferred',
  'migration.entry.done': 'Synced',
  'migration.entry.untitled': 'Untitled recipe',
  'migration.entry.reviewHint': 'You had a newer edit — the local copy was kept on this device.',
  'migration.entry.conflictedHint': 'A different version already exists in your account.',
  'migration.entry.deferredHint': 'Postponed — it was not synced in this run.',
  'migration.entry.heldHint':
    'The outcome could not be confirmed. It will resolve when synchronization resumes.',
  'migration.entry.finishWithoutPhotos': 'Finish without photos',
  'migration.entry.finishWithoutPhotosConfirm.title': 'Finish without photos?',
  'migration.entry.finishWithoutPhotosConfirm.body':
    'The recipe syncs without the photos that could not be confirmed. The photo files stay on this device.',
  'migration.entry.finishWithoutPhotosConfirm.confirm': 'Finish without photos',

  'migration.section.attention': 'Needs your attention',
  'migration.actError': 'The action could not be completed. Try again.',

  'migration.pendingCreates.title': {
    one: '%{count} recipe waiting to sync',
    other: '%{count} recipes waiting to sync',
  },
  'migration.pendingCreates.uncertain':
    'The save outcome could not be confirmed — it resolves automatically when connection returns.',
  'migration.pendingCreates.held': 'Waiting for synchronization to resume.',
  'migration.pendingCreates.conflicted':
    'A recipe with this content already exists in your account.',
  'migration.pendingCreates.corrupt': 'The saved data could not be verified — it will not be sent.',
  'migration.pendingCreates.unresolvedAttribution':
    'A recipe with this identity exists on the server, but it cannot be confirmed as yours — its photos will not upload until confirmation resolves. Retry the confirmation or discard the local copy.',
  'migration.pendingCreates.retryConfirm': 'Retry confirmation',
  'migration.pendingCreates.discard': 'Discard',
  'migration.pendingCreates.discardConfirm.title': 'Discard this pending recipe?',
  'migration.pendingCreates.discardConfirm.body':
    'This only removes the local copy. If the save already reached the server, it may appear in your account later.',
  'migration.pendingCreates.discardConfirm.confirm': 'Discard',
  'migration.pendingCreates.untitled': 'Untitled recipe',

  'migration.settings.title': 'Recipe synchronization',
  'migration.settings.status.none': 'No synchronization has run yet.',
  'migration.settings.status.running': 'Synchronization in progress — %{done} of %{total}.',
  'migration.settings.status.paused': 'Paused — resume to continue.',
  'migration.settings.status.aborted': 'Cancelled — unfinished recipes are kept on this device.',
  'migration.settings.status.done': 'Completed — %{done} of %{total} synced.',
  'migration.settings.status.neverAsk': 'The sync prompt is disabled.',
  'migration.settings.startNow': 'Sync now',
  'migration.settings.blockedByUnresolved':
    'A previous synchronization left %{count} recipe(s) pending review — resolve them below before starting a new batch.',
  'migration.settings.resume': 'Resume synchronization',
  'migration.settings.cancel': 'Cancel synchronization',
  'migration.settings.reEnable': 'Re-enable sync prompt',
  'migration.settings.reviewHint': {
    one: '%{count} recipe needs review — a newer local edit was kept on this device.',
    other: '%{count} recipes need review — newer local edits were kept on this device.',
  },
  'migration.settings.loading': 'Loading synchronization state…',
  'migration.settings.error': 'The synchronization state could not be read.',

  'migration.review.badge': 'Local copy kept',
  'migration.review.detail':
    'You edited this recipe while it was syncing — this newer local copy was kept.',

  'recipeEditor.saveAsCopy': 'Save as copy',
  'recipeEditor.saveConflict':
    'This recipe changed since you started editing — your version could not replace it.',
  'recipeEditor.saveConflictHint': 'You can save your edits as a new copy instead.',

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
