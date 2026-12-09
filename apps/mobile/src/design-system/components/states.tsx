import { ActivityIndicator, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import type { ComponentType } from 'react';
import type { SvgProps } from 'react-native-svg';
import { CloudOff, Inbox } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth, spacing } from '@/design-system/tokens';
import { useI18n } from '@/i18n';
import { AppText } from './AppText';
import { Button } from './Button';

type IconComponent = ComponentType<SvgProps & { size?: number; strokeWidth?: number }>;

interface StateViewProps {
  icon: IconComponent;
  title: string;
  message?: string;
  action?: React.ReactNode;
  iconColor: string;
}

function StateView({ icon: Icon, title, message, action, iconColor }: StateViewProps) {
  return (
    <View style={styles.container} accessibilityRole="text">
      <Icon size={iconSizes.xxl} strokeWidth={iconStrokeWidth} color={iconColor} />
      <AppText variant="heading" style={styles.title}>
        {title}
      </AppText>
      {message ? (
        <AppText variant="body" color="textSecondary" style={styles.message}>
          {message}
        </AppText>
      ) : null}
      {action ? <View style={styles.action}>{action}</View> : null}
    </View>
  );
}

export function LoadingState({ label, style }: { label?: string; style?: StyleProp<ViewStyle> }) {
  const { colors } = useTheme();
  const { t } = useI18n();
  return (
    <View
      style={[styles.container, style]}
      accessibilityRole="progressbar"
      accessibilityLabel={label ?? t('states.loading.title')}
      accessibilityLiveRegion="polite"
    >
      <ActivityIndicator size="large" color={colors.primary} />
      <AppText variant="body" color="textSecondary" style={styles.title}>
        {label ?? t('common.loading')}
      </AppText>
    </View>
  );
}

export function EmptyState({
  title,
  message,
  actionTitle,
  onAction,
  style,
}: {
  title?: string;
  message?: string;
  actionTitle?: string;
  onAction?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = useTheme();
  const { t } = useI18n();
  return (
    <View style={style}>
      <StateView
        icon={Inbox}
        title={title ?? t('states.empty.title')}
        message={message}
        iconColor={colors.textSecondary}
        action={
          actionTitle && onAction ? (
            <Button title={actionTitle} variant="secondary" onPress={onAction} />
          ) : undefined
        }
      />
    </View>
  );
}

export function ErrorState({
  title,
  message,
  onRetry,
  retryTitle,
  style,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  retryTitle?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors } = useTheme();
  const { t } = useI18n();
  return (
    <View style={style} accessibilityLiveRegion="assertive">
      <StateView
        icon={CloudOff}
        title={title ?? t('states.error.title')}
        message={message}
        iconColor={colors.error}
        action={
          onRetry ? (
            <Button
              title={retryTitle ?? t('states.error.retry')}
              variant="secondary"
              onPress={onRetry}
            />
          ) : undefined
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xxxl,
    gap: spacing.sm,
  },
  title: { marginTop: spacing.sm, textAlign: 'center' },
  message: { textAlign: 'center' },
  action: { marginTop: spacing.md },
});
