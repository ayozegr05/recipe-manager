import { Text, type TextProps, type TextStyle } from 'react-native';
import { useFontsLoaded } from '@/design-system/fonts';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { textVariants, type ColorScheme, type TextVariantName } from '@/design-system/tokens';

export interface AppTextProps extends TextProps {
  /** Typography token variant. Default: 'body'. */
  variant?: TextVariantName;
  /** Semantic color role. Default: 'text'. */
  color?: keyof Pick<
    ColorScheme,
    'text' | 'textSecondary' | 'primary' | 'error' | 'onPrimary' | 'onAccent' | 'onError'
  >;
}

/**
 * Base text component — every user-facing string renders through it so
 * variants, font families and semantic colors stay consistent.
 * `allowFontScaling` stays enabled (default) for OS font scaling.
 */
export function AppText({ variant = 'body', color = 'text', style, ...rest }: AppTextProps) {
  const { colors } = useTheme();
  const fontsLoaded = useFontsLoaded();
  const v: TextStyle = textVariants[variant];
  return (
    <Text
      {...rest}
      style={[
        {
          color: colors[color],
          // Custom families are only named when actually loaded — after a
          // font-load failure we fall back to system fonts explicitly
          // instead of requesting faces that do not exist.
          fontFamily: fontsLoaded ? v.fontFamily : undefined,
          fontSize: v.fontSize,
          lineHeight: v.lineHeight,
          letterSpacing: v.letterSpacing,
        },
        style,
      ]}
    />
  );
}
