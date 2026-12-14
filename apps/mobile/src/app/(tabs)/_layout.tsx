import { Pressable, StyleSheet, View, type PressableProps } from 'react-native';
import { Tabs } from 'expo-router';
import { BookOpen, FolderOpen, Heart, Plus, Settings } from 'lucide-react-native';
import { useI18n } from '@/i18n';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, radii, spacing } from '@/design-system/tokens';

/**
 * Main navigation: Recipes / Categories / Add / Favorites / Settings.
 * The central Add button is a filled primary circle that routes to the
 * explicit creation placeholder (real flows land in Phase 2D).
 * tabBarHideOnKeyboard keeps the bar off-screen while typing.
 */
type AddTabButtonProps = {
  onPress?: PressableProps['onPress'];
  accessibilityLabel?: string;
  // React Navigation forwards tabBarAccessibilityLabel as 'aria-label'.
  'aria-label'?: string;
};

function AddTabButton({ onPress, accessibilityLabel, 'aria-label': ariaLabel }: AddTabButtonProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? ariaLabel}
      style={({ pressed }) => [styles.addWrap, pressed && { opacity: 0.7 }]}
    >
      <View style={[styles.addButton, { backgroundColor: colors.primary }]}>
        <Plus size={iconSizes.xl} strokeWidth={iconStrokeWidth} color={colors.onPrimary} />
      </View>
    </Pressable>
  );
}

export default function TabsLayout() {
  const { t } = useI18n();
  const { colors } = useTheme();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.textSecondary,
        tabBarHideOnKeyboard: true,
        tabBarStyle: {
          backgroundColor: colors.surface,
          borderTopColor: colors.border,
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t('nav.recipes'),
          tabBarAccessibilityLabel: t('nav.recipes'),
          tabBarIcon: ({ color, size }) => (
            <BookOpen color={color} size={size} strokeWidth={iconStrokeWidth} />
          ),
        }}
      />
      <Tabs.Screen
        name="categories"
        options={{
          title: t('nav.categories'),
          tabBarAccessibilityLabel: t('nav.categories'),
          tabBarIcon: ({ color, size }) => (
            <FolderOpen color={color} size={size} strokeWidth={iconStrokeWidth} />
          ),
        }}
      />
      <Tabs.Screen
        name="add"
        options={{
          title: t('nav.add'),
          tabBarAccessibilityLabel: t('nav.add'),
          tabBarButton: (props) => <AddTabButton {...props} />,
        }}
      />
      <Tabs.Screen
        name="favorites"
        options={{
          title: t('nav.favorites'),
          tabBarAccessibilityLabel: t('nav.favorites'),
          tabBarIcon: ({ color, size }) => (
            <Heart color={color} size={size} strokeWidth={iconStrokeWidth} />
          ),
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: t('nav.settings'),
          tabBarAccessibilityLabel: t('nav.settings'),
          tabBarIcon: ({ color, size }) => (
            <Settings color={color} size={size} strokeWidth={iconStrokeWidth} />
          ),
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  addWrap: { alignItems: 'center', justifyContent: 'center' },
  addButton: {
    width: spacing.huge,
    height: spacing.huge,
    borderRadius: radii.pill,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: -spacing.sm,
  },
});
