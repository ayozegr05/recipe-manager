import { useState } from 'react';
import { StyleSheet, View, type TextLayoutEvent } from 'react-native';
import { useTheme } from '@/design-system/theme/ThemeProvider';
import { AppText, type AppTextProps } from '@/design-system/components';

type TextLayoutLine = TextLayoutEvent['nativeEvent']['lines'][number];

const STRIKE_THICKNESS = 1.5;

export interface StrikeTextProps extends AppTextProps {
  /** Draws the strike lines when true. */
  struck: boolean;
  /** Prefix for the overlay line testIDs (`${testID}-strike-${i}`). */
  testID?: string;
}

interface StrikeLine {
  x: number;
  y: number;
  width: number;
}

function sameLines(a: StrikeLine[], b: StrikeLine[]): boolean {
  return (
    a.length === b.length &&
    a.every((line, i) => line.x === b[i].x && line.y === b[i].y && line.width === b[i].width)
  );
}

/** Vertical middle of the lowercase body — baseline minus half the x-height. */
function strikeY(line: TextLayoutLine): number {
  if (line.ascender != null && line.xHeight != null && line.xHeight > 0) {
    return line.y + line.ascender - line.xHeight / 2;
  }
  return line.y + line.height * 0.55;
}

/**
 * Text with a reliable strikethrough. Android's native
 * `textDecorationLine` proved unreliable when toggled at runtime (the
 * decoration appeared once, vanished and never came back, and was
 * invisible on the secondary line), so the strike is drawn as thin
 * absolutely-positioned bars from the REAL per-line geometry reported
 * by `onTextLayout`: one bar per rendered line, exactly as wide as the
 * glyphs, never crossing empty space or neighboring elements. Layout is
 * measured once per text/width/font-scale change and cached in state,
 * so toggling `struck` only mounts/unmounts the bars — it never
 * re-styles the Text itself.
 */
export function StrikeText({ struck, testID, onTextLayout, ...rest }: StrikeTextProps) {
  const { colors } = useTheme();
  const [lines, setLines] = useState<StrikeLine[]>([]);

  const handleLayout = (event: TextLayoutEvent) => {
    const next = event.nativeEvent.lines.map((line) => ({
      x: line.x,
      y: strikeY(line),
      width: line.width,
    }));
    setLines((prev) => (sameLines(prev, next) ? prev : next));
    onTextLayout?.(event);
  };

  return (
    <View>
      <AppText {...rest} testID={testID} onTextLayout={handleLayout} />
      {struck &&
        lines.map((line, index) => (
          <View
            key={index}
            pointerEvents="none"
            accessible={false}
            testID={testID ? `${testID}-strike-${index}` : undefined}
            style={[
              styles.strike,
              {
                left: line.x,
                top: line.y - STRIKE_THICKNESS / 2,
                width: line.width,
                backgroundColor: colors.textSecondary,
              },
            ]}
          />
        ))}
    </View>
  );
}

const styles = StyleSheet.create({
  strike: { position: 'absolute', height: STRIKE_THICKNESS, borderRadius: STRIKE_THICKNESS / 2 },
});
