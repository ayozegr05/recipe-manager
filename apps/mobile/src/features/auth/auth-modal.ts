import { router, type Href } from 'expo-router';

/**
 * Centralized safe dismissal for the auth modal. The root stack is anchored
 * on `(tabs)`, so `dismissAll` pops the modal back to the guest screens. When
 * there is nothing to dismiss (e.g. the modal is the only route), navigate to
 * the anchor explicitly instead of dispatching an unhandled POP_TO_TOP.
 */
export function dismissAuthFlow(): void {
  if (router.canDismiss()) {
    router.dismissAll();
  } else {
    router.navigate('/(tabs)' as Href);
  }
}
