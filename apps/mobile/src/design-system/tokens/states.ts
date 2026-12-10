/**
 * Interaction state tokens — pressed/disabled feedback shared by
 * Button, IconButton, Chip and Card.
 */
export const states = {
  /** Opacity applied while a touchable is pressed. */
  pressedOpacity: 0.82,
  /** Opacity applied to disabled controls. */
  disabledOpacity: 0.45,
  /** Minimum touch-target size (WCAG / platform guidance). */
  minTouchTarget: 44,
} as const;
