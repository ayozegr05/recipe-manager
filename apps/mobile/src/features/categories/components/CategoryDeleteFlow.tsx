import { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, View } from 'react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText, Button, Select } from '@/design-system/components';
import { useCategories } from '../lib/CategoriesProvider';
import { CATEGORY_LABEL_KEYS, RECIPE_CATEGORIES } from '@/features/recipes/data/demo-recipes';
import type { CachedCategory } from '../lib/categories-store';
import type { CategoryMutationErrorKind } from '../lib/categories-mutations';
import type { MessageKey } from '@/i18n/locales/en';

/**
 * Delete-with-reassignment flow (Phase 5.1c, design D4) — the user
 * MUST choose a surviving destination before the destructive action
 * arms; the consequences (exactly how many recipes move) are stated
 * verbatim before anything happens. The count is the local replica's
 * own tally — the collection is a full local copy by architecture, so
 * the number is the truth as this device knows it.
 *
 * The destination picker renders ALWAYS — even when the local tally is
 * zero. The server contract requires `reassignTo` unconditionally, and
 * the local zero can never PROVE the server empty (sync lag): recipes
 * this device has not pulled yet may still reference the victim. The
 * empty-state copy says exactly that instead of hiding the choice.
 *
 * Success commits through the provider's write-through AND triggers
 * the recipes lane refresh — the reassignment fan-out propagates to
 * counts/chips/detail through the approved sync mechanism, never
 * through local fabrication.
 */

const ERROR_COPY: Partial<Record<CategoryMutationErrorKind, MessageKey>> = {
  uncertain: 'categories.manage.errorUncertain',
  duplicate: 'categories.manage.errorDuplicate',
  'target-gone': 'categories.manage.errorTargetGone',
  concurrent: 'categories.manage.errorConcurrent',
  'reassign-invalid': 'categories.manage.errorReassignInvalid',
  'not-found': 'categories.manage.errorNotFound',
  'upgrade-required': 'categories.manage.errorUpgrade',
  failed: 'categories.manage.errorFailed',
};

export interface CategoryDeleteFlowProps {
  visible: boolean;
  /** The victim — null renders nothing (never a sheet without subject). */
  category: CachedCategory | null;
  /** Count of recipes currently referencing the victim (local replica). */
  usageCount: number;
  onClose(): void;
  /**
   * Post-success propagation hook — the screen composes the recipes
   * lane refresh here (the approved mechanism: reassignment events
   * arrive through sync, never local fabrication). Invoked AFTER
   * close, fire-and-forget.
   */
  onSuccess?(): void;
}

export function CategoryDeleteFlow({
  visible,
  category,
  usageCount,
  onClose,
  onSuccess,
}: CategoryDeleteFlowProps) {
  const { t } = useI18n();
  const { colors } = useTheme();
  const { customs, deleteCategory, categoryMutationBusy, refresh } = useCategories();
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setTarget(undefined);
      setError(null);
    }
  }, [visible]);

  // Valid destinations: every seed + every OTHER custom of this owner.
  // Seeds localize through the bundled label keys; customs carry their
  // name verbatim with the distinction accessory, exactly like the
  // editor picker.
  const options = useMemo(() => {
    const seedOptions = RECIPE_CATEGORIES.map((id) => ({
      value: id as string,
      label: t(CATEGORY_LABEL_KEYS[id] as MessageKey),
    }));
    const customOptions = customs
      .filter((c) => c.stableId !== category?.stableId)
      .map((c) => ({
        value: c.stableId,
        label: c.name,
        accessoryLabel: t('categories.customBadge'),
      }));
    return [...seedOptions, ...customOptions];
  }, [customs, category?.stableId, t]);

  if (!category) return null;

  const confirm = async () => {
    if (categoryMutationBusy) return;
    if (!target) {
      setError(t('categories.manage.errorReassignRequired'));
      return;
    }
    if (target === category.stableId) {
      setError(t('categories.manage.errorReassignInvalid'));
      return;
    }
    const result = await deleteCategory(category.stableId, target);
    if (result.kind === 'success') {
      onClose();
      // The approved propagation mechanism is composed by the screen:
      // the recipes lane pulls the reassignment events through its own
      // sync; counts/chips/detail recompute from the replica — zero
      // local fabrication.
      onSuccess?.();
      return;
    }
    if (result.kind === 'error') {
      setError(t(ERROR_COPY[result.error] ?? 'categories.manage.errorFailed'));
      if (result.error === 'target-gone') {
        // The chosen destination no longer exists server-side. Keeping it
        // selected would invite a retry that can never succeed — clear it
        // so the user consciously re-picks, and converge the picker options
        // through the existing owner-fenced refresh infrastructure (never
        // a local fabrication: the refresh is the approved truth lane).
        setTarget(undefined);
        void refresh();
      }
    }
  };

  const body =
    usageCount > 0
      ? t('categories.manage.deleteBody', { count: usageCount, name: category.name })
      : t('categories.manage.deleteEmptyBody', { name: category.name });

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
            {t('categories.manage.deleteTitle')}
          </AppText>
          <AppText variant="body" color="textSecondary">
            {body}
          </AppText>
          <Select
            label={t('categories.manage.reassignLabel')}
            placeholder={t('categories.manage.reassignPlaceholder')}
            value={target}
            options={options}
            onChange={(v) => {
              setTarget(v);
              if (error) setError(null);
            }}
            error={error ?? undefined}
            required
            emphasizeLabel
            disabled={categoryMutationBusy}
            testID="category-reassign-select"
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
              title={t('categories.manage.deleteConfirm')}
              variant="danger"
              onPress={() => void confirm()}
              loading={categoryMutationBusy}
              style={styles.action}
              testID="category-delete-confirm"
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
