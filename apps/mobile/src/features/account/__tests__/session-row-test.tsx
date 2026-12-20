import { render, screen } from '@testing-library/react-native';
import type { SessionInfo } from '@recipe-manager/shared';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';
import { SessionRow } from '../SessionRow';

const ses = (over: Partial<SessionInfo> = {}): SessionInfo => ({
  id: 'a'.repeat(24),
  deviceInfo: undefined,
  createdAt: '2027-01-01T00:00:00.000Z',
  rotatedAt: '2027-01-02T00:00:00.000Z',
  expiresAt: '2027-02-01T00:00:00.000Z',
  current: true,
  ...over,
});

const mount = (s: SessionInfo) =>
  render(
    <ThemeProvider>
      <I18nProvider>
        <SessionRow session={s} outcome={undefined} revoking={false} onRevoke={jest.fn()} />
      </I18nProvider>
    </ThemeProvider>,
  );

describe('SessionRow — badge at large font scale', () => {
  it('wraps the "current" badge under the label instead of clipping it', async () => {
    await mount(
      ses({
        deviceInfo:
          'Este dispositivo con un nombre de modelo extremadamente largo para simular 200 %',
      }),
    );
    // both must render — the badge never leaves the tree
    expect(
      screen.getByText(
        'Este dispositivo con un nombre de modelo extremadamente largo para simular 200 %',
      ),
    ).toBeTruthy();
    const badge = screen.getByText('This device');
    expect(badge).toBeTruthy();
    // the title row must allow wrapping — regression: fixed row clipped the badge
    let node: { props: { style?: unknown }; parent: typeof node | null } | null = badge;
    while (node && !JSON.stringify(node.props.style).includes('wrap')) {
      node = node.parent;
    }
    expect(node).toBeTruthy();
  });
});
