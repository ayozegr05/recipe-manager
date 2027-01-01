import { useEffect, useState } from 'react';
import { Keyboard, Modal, Pressable, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Button, TextInput } from '@/design-system/components';
import { useCategories } from '../lib/CategoriesProvider';
import {
  validateCategoryNameInput,
  type CategoryMutationErrorKind,
} from '../lib/categories-mutations';
import type { MessageKey } from '@/i18n/locales/en';

/**
 * Create/rename editor sheet (Phase 5.1c) — a bottom-anchored modal.
 *
 * Honesty doctrine:
 *  - NOTHING is optimistic: the save button spins until the server
 *    confirms or rejects, and the sheet closes ONLY on confirmed
 *    success. While the mutation is in flight neither the save nor
 *    the cancel control responds — a dismissal would not cancel the
 *    server request, so pretending otherwise would lie.
 *  - Client-side validation mirrors the server contract verbatim and
 *    spares the round-trip for input the server would reject; the
 *    server stays the sole authority (its 409/422 surface verbatim).
 *  - Every typed failure renders its own copy in place — the sheet
 *    stays open so the user can correct and retry.
 */

const ERROR_COPY: Record<CategoryMutationErrorKind, MessageKey> = {
  uncertain: 'categories.manage.errorUncertain',
  duplicate: 'categories.manage.errorDuplicate',
  limit: 'categories.manage.errorLimit',
  'target-gone': 'categories.manage.errorTargetGone',
  concurrent: 'categories.manage.errorConcurrent',
  'reassign-invalid': 'categories.manage.errorReassignInvalid',
  'not-found': 'categories.manage.errorNotFound',
  'upgrade-required': 'categories.manage.errorUpgrade',
  validation: 'categories.manage.errorFailed',
  failed: 'categories.manage.errorFailed',
};

export interface CategoryEditorSheetProps {
  visible: boolean;
  mode: 'create' | 'rename';
  /** Rename prefill + target — required in rename mode. */
  initialName?: string;
  stableId?: string;
  onClose(): void;
}

export function CategoryEditorSheet({
  visible,
  mode,
  initialName,
  stableId,
  onClose,
}: CategoryEditorSheetProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { createCategory, renameCategory, categoryMutationBusy } = useCategories();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Re-seed the draft every time the sheet OPENS — never carry one
  // category's name into another's edit, never keep a failed attempt
  // hidden for the next opening.
  useEffect(() => {
    if (visible) {
      setName(initialName ?? '');
      setError(null);
    }
  }, [visible, initialName]);

  const submit = async () => {
    if (categoryMutationBusy) return; // double-tap guard — the button is already dead
    const verdict = validateCategoryNameInput(name);
    if (verdict !== 'ok') {
      setError(
        t(
          verdict === 'too-long'
            ? 'categories.manage.errorTooLong'
            : 'categories.manage.errorRequired',
        ),
      );
      return;
    }
    const result =
      mode === 'create' ? await createCategory(name) : await renameCategory(stableId ?? '', name);
    if (result.kind === 'success') {
      Keyboard.dismiss();
      onClose();
      return;
    }
    if (result.kind === 'error') setError(t(ERROR_COPY[result.error]));
    // 'busy'/'stale' are silent by design: busy cannot happen through
    // live UI (the button is disabled), stale means the session is
    // gone and this surface is unmounting anyway.
  };

  const title = t(
    mode === 'create' ? 'categories.manage.createTitle' : 'categories.manage.renameTitle',
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={() => {
        if (!categoryMutationBusy) onClose();
      }}
    >
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropTap}
          accessibilityLabel={t('common.cancel')}
          onPress={() => {
            if (!categoryMutationBusy) onClose();
          }}
        />
        <View style={[styles.sheet, { backgroundColor: colors.surface }]} accessibilityViewIsModal>
          <AppText variant="heading" accessibilityRole="header" style={styles.title}>
            {title}
          </AppText>
          <TextInput
            label={t('categories.manage.nameLabel')}
            placeholder={t('categories.manage.namePlaceholder')}
            value={name}
            onChangeText={(v) => {
              setName(v);
              if (error) setError(null);
            }}
            error={error ?? undefined}
            required
            emphasizeLabel
            editable={!categoryMutationBusy}
            autoFocus
            maxLength={60}
            testID="category-name-input"
          />
          <View style={styles.actions}>
            <Button
              title={t('common.cancel')}
              variant="ghost"
              onPress={onClose}
              disabled={categoryMutationBusy}
              style={styles.action}
            />
            <Button
              title={t(mode === 'create' ? 'categories.manage.create' : 'categories.manage.save')}
              onPress={() => void submit()}
              loading={categoryMutationBusy}
              style={styles.action}
              testID="category-editor-submit"
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.4)' },
  backdropTap: { flex: 1 },
  sheet: {
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
    padding: spacing.lg,
    gap: spacing.md,
  },
  title: { marginBottom: spacing.xs },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  action: { flex: 1 },
});
