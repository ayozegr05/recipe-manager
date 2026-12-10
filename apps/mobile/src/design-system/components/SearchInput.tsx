import { StyleSheet, View } from 'react-native';
import { Search, X } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing, states } from '@/design-system/tokens';
import { useI18n } from '@/i18n';
import { IconButton } from './IconButton';
import { TextInput, type TextInputProps } from './TextInput';

export interface SearchInputProps extends Omit<TextInputProps, 'label'> {
  onClear?: () => void;
}

/**
 * Search field: leading search glyph (decorative) + trailing clear
 * button when a value is present. The clear action is a real button,
 * not just an icon affordance.
 */
export function SearchInput({ value, onClear, ...rest }: SearchInputProps) {
  const { colors } = useTheme();
  const { t } = useI18n();

  return (
    <View style={styles.wrapper}>
      <Search
        size={iconSizes.md}
        strokeWidth={iconStrokeWidth}
        color={colors.textSecondary}
        style={styles.leading}
      />
      <TextInput
        {...rest}
        value={value}
        accessibilityRole="search"
        placeholder={rest.placeholder ?? t('common.search.placeholder')}
        style={styles.input}
      />
      {value && onClear ? (
        <IconButton
          icon={X}
          size="sm"
          tone="textSecondary"
          accessibilityLabel={t('common.cancel')}
          onPress={onClear}
          style={styles.clear}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { justifyContent: 'center' },
  leading: { position: 'absolute', left: spacing.md, zIndex: 1 },
  input: {
    paddingLeft: spacing.xxxl + spacing.xs,
    // Reserve the 44 px clear-button slot (+its xs margin) so typed text
    // never runs underneath it — the space is kept even when no clear
    // handler is wired, keeping layout stable.
    paddingRight: states.minTouchTarget + spacing.xs,
  },
  clear: { position: 'absolute', right: spacing.xs },
});
