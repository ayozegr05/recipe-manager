import { act, fireEvent, screen } from '@testing-library/react-native';
import { Text } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import {
  autoScrollSpeed,
  clampScrollY,
  clampTranslate,
  computeDropIndex,
  SortableList,
  type SortableRowDrag,
} from '../components/editor/SortableList';

/**
 * The vertical drag is bounded: the row is clamped to the list during
 * the pan, and the drop target is the slot whose boundary the dragged
 * center crossed — always a valid index, even for flung gestures.
 */
describe('computeDropIndex', () => {
  // Three equal rows of 64px: tops at 0, 64, 128.
  const tops = [0, 64, 128];
  const heights = [64, 64, 64];

  it('stays put on a short drag', () => {
    expect(computeDropIndex(tops, heights, 0, 20)).toBe(0);
    expect(computeDropIndex(tops, heights, 1, -20)).toBe(1);
    expect(computeDropIndex(tops, heights, 1, 10)).toBe(1);
  });

  it('crosses into the next slot past the boundary', () => {
    // Row 0 dragged down: center crosses tops[1]=64 at translate > 32.
    expect(computeDropIndex(tops, heights, 0, 40)).toBe(1);
    expect(computeDropIndex(tops, heights, 0, 120)).toBe(2);
    // Row 2 dragged up: center crosses tops[1]=64 at translate < -96.
    expect(computeDropIndex(tops, heights, 2, -60)).toBe(1);
    expect(computeDropIndex(tops, heights, 2, -160)).toBe(0);
  });

  it('reaches the edge slots at the clamped extremes', () => {
    // Fully onto the first slot / the last slot must actually land.
    expect(computeDropIndex(tops, heights, 1, -64)).toBe(0);
    expect(computeDropIndex(tops, heights, 0, 128)).toBe(2);
  });

  it('clamps the result for exaggerated gestures', () => {
    expect(computeDropIndex(tops, heights, 1, 2000)).toBe(2);
    expect(computeDropIndex(tops, heights, 1, -2000)).toBe(0);
    expect(computeDropIndex([0], [64], 0, 500)).toBe(0);
  });

  it('works with variable-height rows', () => {
    // Rows of 40, 120, 48: tops at 0, 40, 160; boundaries at 40 and 160.
    const vTops = [0, 40, 160];
    const vHeights = [40, 120, 48];
    // Tall row dragged down past the small last row's boundary.
    expect(computeDropIndex(vTops, vHeights, 1, 120)).toBe(2);
    expect(computeDropIndex(vTops, vHeights, 1, -30)).toBe(1);
    expect(computeDropIndex(vTops, vHeights, 1, -80)).toBe(0);
    expect(computeDropIndex(vTops, vHeights, 2, -140)).toBe(1);
    expect(computeDropIndex(vTops, vHeights, 2, -180)).toBe(0);
  });
});

describe('clampTranslate', () => {
  const tops = [0, 64, 128];
  const heights = [64, 64, 64];

  it('keeps the row inside the list bounds', () => {
    expect(clampTranslate(tops, heights, 0, -50)).toBe(0);
    expect(clampTranslate(tops, heights, 0, 200)).toBe(128);
    expect(clampTranslate(tops, heights, 1, -200)).toBe(-64);
    expect(clampTranslate(tops, heights, 1, 500)).toBe(64);
    expect(clampTranslate(tops, heights, 2, 500)).toBe(0);
    expect(clampTranslate(tops, heights, 2, -500)).toBe(-128);
  });
});

describe('long lists', () => {
  // 12 rows of 50 px — tops 0,50,…,550; every slot must stay reachable.
  const tops = Array.from({ length: 12 }, (_, i) => i * 50);
  const heights = Array.from({ length: 12 }, () => 50);

  it('reaches both ends from the middle', () => {
    expect(computeDropIndex(tops, heights, 5, 2000)).toBe(11);
    expect(computeDropIndex(tops, heights, 5, -2000)).toBe(0);
    expect(clampTranslate(tops, heights, 5, 2000)).toBe(300);
    expect(clampTranslate(tops, heights, 5, -2000)).toBe(-250);
  });

  it('lands on every crossed slot in order', () => {
    // Dragging row 0 down crosses tops[j] one by one.
    expect(computeDropIndex(tops, heights, 0, 26)).toBe(1);
    expect(computeDropIndex(tops, heights, 0, 76)).toBe(2);
    expect(computeDropIndex(tops, heights, 0, 526)).toBe(11);
  });
});

describe('autoScrollSpeed', () => {
  const viewport = 400; // edge zones: relY<72 up, relY>328 down

  it('is zero inside the middle band', () => {
    expect(autoScrollSpeed(100, viewport)).toBe(0);
    expect(autoScrollSpeed(200, viewport)).toBe(0);
    expect(autoScrollSpeed(72, viewport)).toBe(0);
    expect(autoScrollSpeed(328, viewport)).toBe(0);
  });

  it('accelerates towards the edges and clamps at ±AUTO_SCROLL_PX', () => {
    expect(autoScrollSpeed(0, viewport)).toBe(-14);
    expect(autoScrollSpeed(400, viewport)).toBe(14);
    // Mid-edge: partial speed proportional to depth into the zone.
    expect(autoScrollSpeed(36, viewport)).toBeCloseTo(-7);
    expect(autoScrollSpeed(364, viewport)).toBeCloseTo(7);
  });
});

describe('clampScrollY', () => {
  it('bounds the offset to the real content extent', () => {
    expect(clampScrollY(-50, 1000, 400)).toBe(0);
    expect(clampScrollY(200, 1000, 400)).toBe(200);
    expect(clampScrollY(9999, 1000, 400)).toBe(600);
    // Content shorter than the viewport cannot scroll at all.
    expect(clampScrollY(100, 300, 400)).toBe(0);
  });
});

/**
 * Gesture performance contract: moving the finger must NEVER re-render
 * the list — the dragged row follows via an Animated.Value and only
 * drag start/end touch React state. Measured here by counting
 * renderItem invocations across a long move sequence.
 */
describe('gesture rendering', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}` }));

  const evt = (y: number, prevY: number, ts: number) =>
    ({
      nativeEvent: { touches: [{ pageX: 0, pageY: y }] },
      touchHistory: {
        mostRecentTimeStamp: ts,
        numberActiveTouches: 1,
        indexOfSingleActiveTouch: 0,
        touchBank: [
          {
            touchActive: true,
            currentPageX: 0,
            currentPageY: y,
            currentTimeStamp: ts,
            previousPageX: 0,
            previousPageY: prevY,
            previousTimeStamp: ts - 10,
          },
        ],
      },
    }) as never;

  it('performs zero React renders while the gesture moves', async () => {
    let renderCalls = 0;
    const renderItem = (item: { id: string }, _index: number, drag: SortableRowDrag) => {
      renderCalls++;
      return (
        <Text testID={`row-${item.id}`} onLongPress={drag.onDragStart}>
          {item.id}
        </Text>
      );
    };
    await renderWithProviders(
      <SortableList
        data={items}
        keyExtractor={(i) => i.id}
        renderItem={renderItem}
        onReorder={jest.fn()}
        testID="sortable-list"
      />,
    );
    // Arm the drag on row 0 — one state update, one render batch.
    await fireEvent(screen.getByTestId('row-r0'), 'longPress');
    const list = screen.getByTestId('sortable-list');
    const baseline = renderCalls;
    // Fifty move events — the Animated translate does all the work.
    await act(async () => {
      list.props.onMoveShouldSetResponderCapture(evt(80, 75, 10));
      list.props.onMoveShouldSetResponder(evt(80, 75, 10));
      list.props.onResponderGrant(evt(80, 75, 10));
      for (let i = 1; i <= 50; i++) {
        list.props.onResponderMove(evt(80 + i * 4, 76 + i * 4, 10 + i));
      }
    });
    expect(renderCalls).toBe(baseline);
    // Release commits the order — the drop index math still governs.
    await act(async () => list.props.onResponderRelease(evt(280, 270, 70)));
  });

  it('still commits the boundary-crossing drop on release', async () => {
    const onReorder = jest.fn();
    const renderItem = (item: { id: string }, _index: number, drag: SortableRowDrag) => (
      <Text testID={`row-${item.id}`} onLongPress={drag.onDragStart}>
        {item.id}
      </Text>
    );
    await renderWithProviders(
      <SortableList
        data={items.slice(0, 3)}
        keyExtractor={(i) => i.id}
        renderItem={renderItem}
        onReorder={onReorder}
        testID="sortable-list"
      />,
    );
    await fireEvent(screen.getByTestId('row-r0'), 'longPress');
    const list = screen.getByTestId('sortable-list');
    await act(async () => {
      list.props.onMoveShouldSetResponderCapture(evt(80, 75, 10));
      list.props.onMoveShouldSetResponder(evt(80, 75, 10));
      list.props.onResponderGrant(evt(80, 75, 10));
      list.props.onResponderMove(evt(200, 80, 20)); // dy=120 → center past row 2's top
      list.props.onResponderRelease(evt(200, 200, 30));
    });
    // dy=120 on 64px rows: center lands past tops[2]=128? 120+32=152 > 128.
    expect(onReorder).toHaveBeenCalledWith(0, 2);
  });
});
