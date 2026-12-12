import { useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  View,
  type ImageSourcePropType,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { radii, spacing } from '@/design-system/tokens';
import { AppText } from '@/design-system/components';
import { useI18n } from '@/i18n';
import { RecipeImage } from './RecipeImage';

export interface RecipePhotoCarouselProps {
  sources: ImageSourcePropType[];
  /** Width/height ratio — 16:9 hero in detail. */
  aspectRatio?: number;
  borderRadius?: number;
  testID?: string;
}

/**
 * Hero gallery for the recipe detail: a single photo renders exactly the
 * previous RecipeImage experience (no indicators, no controls); multiple
 * photos page horizontally with a position indicator — dots for sighted
 * users plus an accessibilityValue-style "n of total" announcement.
 */
export function RecipePhotoCarousel({
  sources,
  aspectRatio = 16 / 9,
  borderRadius = radii.lg,
  testID = 'photo-carousel',
}: RecipePhotoCarouselProps) {
  const { colors } = useTheme();
  const { t } = useI18n();
  const [pageWidth, setPageWidth] = useState(0);
  const [index, setIndex] = useState(0);

  if (sources.length <= 1) {
    return (
      <RecipeImage
        source={sources[0]}
        aspectRatio={aspectRatio}
        borderRadius={borderRadius}
        testID={testID}
      />
    );
  }

  const onScrollEnd = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (pageWidth > 0) {
      setIndex(Math.round(event.nativeEvent.contentOffset.x / pageWidth));
    }
  };

  return (
    <View testID={testID}>
      <ScrollView
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onScrollEnd}
        onLayout={(e) => setPageWidth(e.nativeEvent.layout.width)}
        testID={`${testID}-scroller`}
      >
        {sources.map((source, i) => (
          <View key={i} style={{ width: pageWidth || '100%' }}>
            <RecipeImage
              source={source}
              aspectRatio={aspectRatio}
              borderRadius={borderRadius}
              testID={`${testID}-photo-${i}`}
            />
          </View>
        ))}
      </ScrollView>
      <View
        style={styles.indicator}
        accessibilityRole="text"
        accessibilityLabel={t('recipeDetail.photoPosition', {
          current: index + 1,
          total: sources.length,
        })}
        testID={`${testID}-indicator`}
      >
        {sources.map((_, i) => (
          <View
            key={i}
            style={[
              styles.dot,
              { backgroundColor: i === index ? colors.primary : colors.borderStrong },
            ]}
          />
        ))}
        <AppText variant="caption" color="textSecondary" style={styles.counter} accessible={false}>
          {t('recipeDetail.photoPosition', { current: index + 1, total: sources.length })}
        </AppText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  indicator: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    marginTop: spacing.xs,
  },
  dot: { width: 6, height: 6, borderRadius: 3 },
  counter: { marginLeft: spacing.xs },
});
