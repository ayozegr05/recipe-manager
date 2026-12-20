import { AccountScreen } from '@/features/account/AccountScreen';

/**
 * /settings/account — pushed screen (Phase 3E). Plain stack route: Back pops
 * to Settings and the `(tabs)` anchor stays underneath for guest deep links.
 */
export default function AccountRoute() {
  return <AccountScreen />;
}
