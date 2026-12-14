import { useState } from 'react';
import {
  Image,
  StyleSheet,
  View,
  type ImageSourcePropType,
  type LayoutChangeEvent,
} from 'react-native';
import { UtensilsCrossed } from 'lucide-react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { iconSizes, iconStrokeWidth } from '@/design-system/tokens';

export interface RecipeImageProps {
  /** Undefined renders the placeholder directly (photo-less recipes). */
  source?: ImageSourcePropType;
  /** Width/height ratio of the rendered box. Default: 4:3. */
  aspectRatio?: number;
  borderRadius?: number;
  /**
   * When set, emits testID on the image plus `${testID}-wrap` on the
   * measured container and `${testID}-fallback` on the error placeholder.
   */
  testID?: string;
}

/**
 * Recipe photo sized from its measured container width, never from the
 * asset's intrinsic dimensions — `aspectRatio` alone on <Image> proved
 * unreliable in this tree (photos fell back to intrinsic height and
 * broke the grid). `aspectRatio` is kept as the first-pass estimate so
 * the initial layout already lands near the final box; the measured
 * explicit height then pins it exactly. `cover` centers the crop. A
 * failed load renders an icon placeholder in the same measured box.
 */
export function RecipeImage({
  source,
  aspectRatio = 4 / 3,
  borderRadius = 0,
  testID,
}: RecipeImageProps) {
  const { colors } = useTheme();
  const [failed, setFailed] = useState(false);
  const noSource = source == null;
  const [width, setWidth] = useState(0);
  const height = width > 0 ? width / aspectRatio : undefined;
  const corners = { borderRadius };

  const handleLayout = (event: LayoutChangeEvent) => {
    const next = event.nativeEvent.layout.width;
    if (next > 0 && next !== width) setWidth(next);
  };

  return (
    <View
      style={[styles.wrap, corners]}
      onLayout={handleLayout}
      testID={testID ? `${testID}-wrap` : undefined}
    >
      {failed || noSource ? (
        <View
          testID={testID ? `${testID}-fallback` : undefined}
          style={[
            styles.fallback,
            corners,
            { aspectRatio, backgroundColor: colors.surfaceSecondary },
            height != null && { height },
          ]}
        >
          <UtensilsCrossed
            size={iconSizes.xl}
            strokeWidth={iconStrokeWidth}
            color={colors.textSecondary}
          />
        </View>
      ) : (
        <Image
          testID={testID}
          source={source}
          style={[styles.image, corners, { aspectRatio }, height != null && { height }]}
          resizeMode="cover"
          accessible={false}
          accessibilityIgnoresInvertColors
          onError={() => setFailed(true)}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { width: '100%', overflow: 'hidden' },
  image: { width: '100%' },
  fallback: { width: '100%', alignItems: 'center', justifyContent: 'center' },
});
