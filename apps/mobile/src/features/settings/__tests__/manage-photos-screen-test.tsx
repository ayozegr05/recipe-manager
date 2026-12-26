// useAuth throws outside AuthProvider — the depsOverride seam makes
// production wiring irrelevant here, so a bare stub satisfies the hook.
jest.mock('@/features/auth/AuthProvider', () => {
  // STABLE object — the production provider memoizes its context value;
  // a fresh object per render would invalidate the screen's useMemo on
  // every paint and loop the refresh effect.
  const authStub = {
    authedRequest: async (run: (bearer: string) => Promise<unknown>) => run('test-bearer'),
  };
  return { useAuth: () => authStub };
});

import { createHash } from 'crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { ManagePhotosScreen } from '../ManagePhotosScreen';
import type { ManagePhotosDeps } from '../manage-photos';
import {
  LOCAL_RECIPES_STORAGE_KEY,
  type MigrationPhotoProof,
} from '../../recipes/lib/local-recipe-store';
import { memoryStorage } from '@/test-utils/fake-recipes-backend';

/**
 * UI regression — exceptional rejection mid-deletion (4D.8 close-out):
 * a sha256 failure during the delete-pass revalidation rejects
 * `deleteEligiblePhotos()` wholesale. The screen must catch it: no
// unhandled rejection, zero delete invocations, honest error surface,
 * the stale listing invalidated and the state re-derived safely.
 */

function bytesOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}
function sha256HexSync(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const FILE_NAME = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg';

function harness() {
  const storage = memoryStorage();
  const files = new Map<string, Uint8Array>();
  const bytes = bytesOf('photo-bytes');
  files.set(FILE_NAME, bytes);
  const proof: MigrationPhotoProof = {
    fileName: FILE_NAME,
    localContentHash: sha256HexSync(bytes),
    uploadContentHash: sha256HexSync(bytes),
    ownerId: 'user-1',
    localId: 'local-src-1',
    recipeId: 'r'.repeat(24),
    remotePhotoId: 'photo-remote-1',
    publicId: 'recipme/o/r/p1/g1',
    generation: 'g1',
    runId: 'run-1',
    entrySeq: 0,
    at: '2026-01-01T00:00:00.000Z',
  };
  storage.map.set(
    LOCAL_RECIPES_STORAGE_KEY,
    JSON.stringify({ version: 1, recipes: [], releaseReceipts: [], migrationPhotoProofs: [proof] }),
  );

  const deleteSpy = jest.fn(async (fileName: string) => {
    files.delete(fileName);
  });
  const shaGates = { fail: false };
  const deps: ManagePhotosDeps = {
    storage,
    fs: {
      async list() {
        return [...files.keys()];
      },
      async readBytes(fileName: string) {
        const b = files.get(fileName);
        if (b == null) throw new Error('missing');
        return b;
      },
      delete: deleteSpy,
    },
    verifyRemote: async () => true,
    sha256: async (input: Uint8Array) => {
      if (shaGates.fail) throw new Error('hash backend broken');
      return sha256HexSync(input);
    },
  };
  return { deps, files, deleteSpy, shaGates, bytes };
}

function renderScreen(deps: ManagePhotosDeps) {
  return render(
    <ThemeProvider>
      <I18nProvider>
        <ManagePhotosScreen depsOverride={deps} />
      </I18nProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('ManagePhotosScreen — exceptional deletion rejection', () => {
  it('sha256 rejecting mid-deletion: zero deletes, error visible, state re-derived safely', async () => {
    const h = harness();
    renderScreen(h.deps);

    // Initial listing succeeds — the verified copy renders.
    await waitFor(() => expect(screen.getByTestId('manage-photos-row-0')).toBeTruthy(), {
      timeout: 8000,
    });
    expect(screen.getByTestId('manage-photos-delete')).toBeTruthy();

    // The hash backend breaks BEFORE the user confirms — the delete
    // pass revalidation will reject wholesale.
    h.shaGates.fail = true;

    await act(async () => {
      fireEvent.press(screen.getByTestId('manage-photos-delete'));
    });
    const alertCalls = jest.spyOn(Alert, 'alert').mock.calls;
    expect(alertCalls.length).toBeGreaterThan(0);
    const confirm = alertCalls[alertCalls.length - 1]![2]!.find(
      (b: { style?: string }) => b.style === 'destructive',
    )!;
    await act(async () => {
      confirm.onPress!();
    });

    // Zero physical deletions — the rejection happened inside the
    // revalidation, before any file passed the predicate.
    await waitFor(() => expect(screen.getByTestId('manage-photos-delete-error')).toBeTruthy(), {
      timeout: 8000,
    });
    expect(h.deleteSpy).not.toHaveBeenCalled();
    // Bytes intact — nothing was ever deleted.
    expect(h.files.get(FILE_NAME)).toEqual(h.bytes);
    // No false completion claim anywhere.
    expect(screen.queryByTestId('manage-photos-result')).toBeNull();

    // The re-derivation also fails closed (the hash backend is still
    // broken) → the listing error surface replaces the stale list and
    // the delete action is gone — unknown state, nothing disposable.
    await waitFor(() => expect(screen.getByTestId('manage-photos-error')).toBeTruthy(), {
      timeout: 8000,
    });
    expect(screen.queryByTestId('manage-photos-delete')).toBeNull();

    // State heals → retry re-derives a working listing.
    h.shaGates.fail = false;
    await act(async () => {
      fireEvent.press(screen.getByTestId('manage-photos-retry'));
    });
    await waitFor(() => expect(screen.getByTestId('manage-photos-row-0')).toBeTruthy(), {
      timeout: 8000,
    });
  }, 30000);
});
