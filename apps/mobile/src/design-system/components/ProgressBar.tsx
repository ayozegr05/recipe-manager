import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';

const TRACK_HEIGHT = 5;

export interface ProgressBarProps {
  /** Completed item count. */
  value: number;
  /** Total item count — 0 renders an empty track, never NaN/Infinity. */
  total: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Thin determinate progress track — progressFill (soft sage) over the semantic
 * secondary-surface track, fully rounded ends. Exposes a real
 * `progressbar` role with a 0–100 accessibility value.
 */
export function ProgressBar({ value, total, style, testID }: ProgressBarProps) {
  const { colors } = useTheme();
  const ratio = total > 0 ? Math.min(1, Math.max(0, value / total)) : 0;

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(ratio * 100) }}
      style={[
        styles.track,
        { backgroundColor: colors.surfaceSecondary, borderRadius: TRACK_HEIGHT / 2 },
        style,
      ]}
      testID={testID}
    >
      <View
        style={[
          styles.fill,
          {
            backgroundColor: colors.progressFill,
            borderRadius: TRACK_HEIGHT / 2,
            width: `${ratio * 100}%`,
          },
        ]}
        testID={testID ? `${testID}-fill` : undefined}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  track: { height: TRACK_HEIGHT, width: '100%', overflow: 'hidden' },
  fill: { height: '100%' },
});
