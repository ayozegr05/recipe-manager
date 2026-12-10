import type { ViewStyle } from 'react-native';

/**
 * Elevation — intentionally restrained: the approved aesthetic avoids
 * heavy shadows. `card` is the default raised surface; `none` for flat.
 */
export const elevation = {
  none: {},
  card: {
    shadowColor: '#171B17',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.06,
    shadowRadius: 4,
    elevation: 1,
  },
  raised: {
    shadowColor: '#171B17',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 3,
  },
} as const satisfies Record<string, ViewStyle>;
