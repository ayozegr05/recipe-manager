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
import { ApiNetworkError } from '@/lib/api-client';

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

describe('P1 — finishWithoutPhotos hold on uncertain register (4D.7 fix 3-B)', () => {
  it('register-dispatched uncertain photo → NO finish action even with sibling failure evidence', async () => {
    const storage = memoryStorage();
    const { recipe, files } = makePhotoRecipe('Guest two photos', 2);
    seedGuestPartition(storage, [recipe]);
    const backend = new FakeRecipesBackend();
    const ms = memoryStaging();
    for (const f of files) ms.originals.set(f.fileName, f.bytes);
    const ft = fakeTransfer(backend, ms);
    // Photo 1: exactly three clean upload failures — attempts exhausted,
    // failure evidence journaled. Photo 2: upload lands, register is
    // dispatched and the response is lost while the server is STILL
    // processing — register-dispatched, irreducibly uncertain.
    // Photos are visited interleaved across passes — the failures must
    // be scoped to photo 1 by its publicId or both photos would exhaust.
    const baseUpload = ft.transfer.upload;
    const transfer: MigrationPhotoDeps['transfer'] = {
      ...ft.transfer,
      upload: async (input) => {
        if (input.fields.public_id?.includes('-p1/')) throw new ApiNetworkError();
        return baseUpload(input);
      },
    };
    ft.gates.deferRegisterCommitTimes = 1;
    // Every probe fails too — the landing can neither be confirmed nor
    // ruled out: register-dispatched is irreducibly uncertain and HOLDS.
    ft.gates.getFailTimes = 1000;
    const captured: CapturedMigration = { deps: null };
    const rb = await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
        photoDeps={{ transfer, staging: ms.staging, sha256: async (b) => sha256Hex(b) }}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true), {
      timeout: 8000,
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('migration-sync-now'));
    });

    // The discriminating state: failure evidence on one photo AND a
    // register-dispatched uncertain sibling in the same entry.
    await waitFor(
      () => {
        const entry = recipesCtx.migration.entries[0];
        expect(entry?.status).toBe('photos');
        const photos = entry?.photos ?? [];
        expect(photos.some((p) => p.lastError != null)).toBe(true);
        expect(photos.some((p) => p.state === 'register-dispatched')).toBe(true);
      },
      { timeout: 10000 },
    );

    // The entry surfaces as held — but the finish action must NOT be
    // offered: the server may still bind the register-dispatched bytes,
    // so "finish without photos" would be a false outcome and would
    // risk discarding blobs a durable reference needs.
    expect(screen.getByTestId('migration-entry-0')).toBeTruthy();
    expect(screen.queryByTestId('migration-finish-no-photos-0')).toBeNull();
    // Stays waiting — never a false completion.
    expect(recipesCtx.migration.entries[0]?.status).toBe('photos');
    await act(async () => {
      rb.unmount();
    });
  }, 30000);
});
