/**
 * Typography tokens — Inter (UI) + Lora (editorial headings).
 * Font assets are bundled via @expo-google-fonts (OFL licensed, offline-safe).
 *
 * Variants are consumed through `AppText variant={...}`. Sizes use RN
 * font units, which scale with the OS font-size setting automatically —
 * do not disable `allowFontScaling` on AppText variants.
 */

export const fontFamily = {
  interRegular: 'Inter_400Regular',
  interMedium: 'Inter_500Medium',
  interSemiBold: 'Inter_600SemiBold',
  interBold: 'Inter_700Bold',
  loraMedium: 'Lora_500Medium',
  loraSemiBold: 'Lora_600SemiBold',
  /** Fallback stack while fonts load or if loading fails. */
  system: undefined,
} as const;

export interface TextVariant {
  fontFamily: string | undefined;
  fontSize: number;
  lineHeight: number;
  fontWeight?: '400' | '500' | '600' | '700';
  letterSpacing?: number;
}

export const textVariants = {
  /** Lora — screen titles, hero headings. */
  display: {
    fontFamily: fontFamily.loraSemiBold,
    fontSize: 30,
    lineHeight: 38,
  },
  /** Lora — section titles, recipe names in detail. */
  title: {
    fontFamily: fontFamily.loraMedium,
    fontSize: 22,
    lineHeight: 28,
  },
  /** Inter semibold — card titles, sub-sections. */
  heading: {
    fontFamily: fontFamily.interSemiBold,
    fontSize: 17,
    lineHeight: 24,
  },
  /** Inter — default reading text. */
  body: {
    fontFamily: fontFamily.interRegular,
    fontSize: 15,
    lineHeight: 22,
  },
  /** Inter medium — button labels, emphasized UI text. */
  label: {
    fontFamily: fontFamily.interMedium,
    fontSize: 14,
    lineHeight: 20,
  },
  /** Inter — metadata, hints, timestamps. */
  caption: {
    fontFamily: fontFamily.interRegular,
    fontSize: 12,
    lineHeight: 16,
  },
} as const satisfies Record<string, TextVariant>;

export type TextVariantName = keyof typeof textVariants;
