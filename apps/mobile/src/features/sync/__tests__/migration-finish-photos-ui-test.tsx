// Deterministic uuids + real SHA-256 content hashes — the migration
// journal/runtime ids and the create-intent content validation require
// them (same per-suite convention as migration-engine-test).
let mockUuid = 0;
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot use imports
  const { createHash, randomFillSync } = require('crypto');
  const fill = (n: number) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    randomUUID: () => `uuid-${++mockUuid}`,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      createHash('sha256').update(data).digest('hex'),
  };
});

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import type { PropsWithChildren } from 'react';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import { LOCAL_RECIPES_STORAGE_KEY } from '@/features/recipes/lib/local-recipe-store';
import {
  RecipesProvider,
  useRecipes,
  type RecipesAuthSeam,
} from '@/features/recipes/lib/RecipesProvider';
import type { RecipesApi } from '@/features/recipes/lib/sync-client';
import { FakeRecipesBackend, memoryStorage } from '@/test-utils/fake-recipes-backend';
import {
  fakeTransfer,
  makePhotoRecipe,
  memoryStaging,
  sha256Hex,
} from '@/test-utils/photo-transfer-test-utils';
import { createMigrationEngine, type MigrationPhotoDeps } from '@/features/sync/migration-engine';
import { MigrationPromptCard } from '@/features/sync/components/MigrationPromptCard';
import { MigrationProgressCard } from '@/features/sync/components/MigrationProgressCard';

/**
 * UI regressions for 4D.7 physical-acceptance fix 3-B — the
 * finishWithoutPhotos act availability derived from REAL photo
 * evidence. Isolated in its own file deliberately: jest isolates
 * module state per file and these scenarios drive real photo transfers
 * whose engine/module state must not leak from sibling suites.
 */

const OWNER_A = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };

function authSeam(owner: typeof OWNER_A | null): RecipesAuthSeam | null {
  if (!owner) return null;
  return {
    status: 'authenticated',
    user: { id: owner.userId },
    ownerContext: () => ({ gen: owner.gen, sid: owner.sid, userId: owner.userId, opSeq: 1 }),
    authedRequest: (run) => run('test-bearer'),
  };
}

let recipesCtx: ReturnType<typeof useRecipes>;
function CaptureRecipes() {
  recipesCtx = useRecipes();
  return null;
}

function seedGuestPartition(storage: ReturnType<typeof memoryStorage>, recipes: LocalRecipe[]) {
  storage.map.set(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify({ version: 1, recipes }));
}

function MigrationSurfaces() {
  const { migration } = useRecipes();
  return (
    <>
      <MigrationPromptCard migration={migration} />
      <MigrationProgressCard migration={migration} />
    </>
  );
}

type MigrationEngineDeps = Parameters<typeof createMigrationEngine>[0];

interface CapturedMigration {
  deps: MigrationEngineDeps | null;
  engine?: ReturnType<typeof createMigrationEngine>;
}

function MigrationTree({
  auth,
  api,
  storage,
  captured,
  photoDeps = null,
}: PropsWithChildren<{
  auth: RecipesAuthSeam | null;
  api: RecipesApi;
  storage: ReturnType<typeof memoryStorage>;
  captured: CapturedMigration;
  photoDeps?: MigrationPhotoDeps | null;
}>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <RecipesProvider
          auth={auth}
          api={api}
          storage={storage}
          migrationPhotoDeps={photoDeps}
          migrationPollIntervalMs={40}
          migrationEngineFactory={(deps) => {
            captured.deps = deps;
            const engine = createMigrationEngine(deps);
            captured.engine = engine;
            return engine;
          }}
        >
          <CaptureRecipes />
          <MigrationSurfaces />
        </RecipesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

beforeEach(() => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

function photoDepsFor(ft: ReturnType<typeof fakeTransfer>, ms: ReturnType<typeof memoryStaging>) {
  const deps: MigrationPhotoDeps = {
    transfer: ft.transfer,
    staging: ms.staging,
    sha256: async (bytes) => sha256Hex(bytes),
  };
  return deps;
}

describe('P1 — finishWithoutPhotos: recoverable failure act (4D.7 fix 3-B)', () => {
  it('recoverable upload failure → action visible, confirmation, honest outcome', async () => {
    const storage = memoryStorage();
    const { recipe, files } = makePhotoRecipe('Guest with photo', 1);
    seedGuestPartition(storage, [recipe]);
    const backend = new FakeRecipesBackend();
    const ms = memoryStaging();
    for (const f of files) ms.originals.set(f.fileName, f.bytes);
    const ft = fakeTransfer(backend, ms);
    // Every upload attempt fails cleanly — after the attempt cap the
    // photo carries journaled failure evidence at photos[i].lastError.
    ft.gates.uploadFailTimes = 100;
    const captured: CapturedMigration = { deps: null };
    const r = await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
        photoDeps={photoDepsFor(ft, ms)}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true), { timeout: 8000 });
    await act(async () => {
      fireEvent.press(screen.getByTestId('migration-sync-now'));
    });

    // The recipe create lands; the photo exhausts its attempts and the
    // entry holds in photos with REAL failure evidence — the action
    // must surface now (it never did before the fix: the card read the
    // wrong field).
    await waitFor(() => expect(screen.getByTestId('migration-entry-0')).toBeTruthy(), {
      timeout: 8000,
    });
    await waitFor(
      () => {
        const entry = recipesCtx.migration.entries[0];
        expect(entry?.status).toBe('photos');
        expect((entry?.photos ?? []).some((p) => p.lastError != null)).toBe(true);
      },
      { timeout: 8000 },
    );
    await waitFor(() => expect(screen.getByTestId('migration-finish-no-photos-0')).toBeTruthy());

    // The explicit act requires confirmation — never fires by default.
    fireEvent.press(screen.getByTestId('migration-finish-no-photos-0'));
    const alertCalls = jest.spyOn(Alert, 'alert').mock.calls;
    expect(alertCalls.length).toBeGreaterThan(0);
    const confirm = alertCalls[alertCalls.length - 1]![2]!.find(
      (b: { style?: string }) => b.style === 'destructive',
    )!;
    await act(async () => {
      confirm.onPress!();
    });

    // Honest outcome: the entry resolves done, the server copy carries
    // ZERO photos — no proof was minted without a demonstrable upload.
    await waitFor(
      () => {
        expect(recipesCtx.migration.entries[0]?.status).toBe('done');
      },
      { timeout: 8000 },
    );
    const serverDoc = [...backend.docs.values()].find((d) => d.deletedAt == null);
    expect(serverDoc).toBeTruthy();
    expect((serverDoc as { photos?: unknown[] }).photos ?? []).toHaveLength(0);
    expect(screen.queryByTestId('migration-finish-no-photos-0')).toBeNull();
    // Explicit unmount — the exhausted photo is re-evidenced every drive
    // pass, so a mounted tree keeps re-rendering and would overwrite the
    // shared capture for any later test in this file.
    await act(async () => {
      r.unmount();
    });
  }, 30000);
});
