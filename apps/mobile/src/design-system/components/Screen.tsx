import { ScrollView, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import type { PropsWithChildren } from 'react';
import { SafeAreaView, type Edge } from 'react-native-safe-area-context';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { pageGutter } from '@/design-system/tokens';

export interface ScreenProps extends PropsWithChildren {
  /** Wrap content in a ScrollView. Default: false. */
  scroll?: boolean;
  /** Apply horizontal page gutter. Default: true. */
  padded?: boolean;
  /** Safe-area edges. Default: top+left+right (bottom left to the tab bar). */
  edges?: Edge[];
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
}

/**
 * Screen container — themed background, safe-area insets and the
 * standard page gutter. Compose screens inside it.
 */
export function Screen({
  children,
  scroll = false,
  padded = true,
  edges = ['top', 'left', 'right'],
  style,
  contentStyle,
}: ScreenProps) {
  const { colors } = useTheme();
  const content = (
    <View style={[styles.content, padded && { paddingHorizontal: pageGutter }, contentStyle]}>
      {children}
    </View>
  );

  return (
    <SafeAreaView
      edges={edges}
      style={[styles.root, { backgroundColor: colors.background }, style]}
    >
      {scroll ? (
        <ScrollView contentContainerStyle={styles.scrollContent}>{content}</ScrollView>
      ) : (
        content
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  scrollContent: { flexGrow: 1 },
});
