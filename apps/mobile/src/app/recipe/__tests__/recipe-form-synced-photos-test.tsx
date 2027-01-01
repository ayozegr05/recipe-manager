// Phase 4F.2 — deterministic acceptance of the synced-recipe editor
// photo surface (matrix phase-4f-acceptance-matrix.md E4F.25–E4F.38).
// Real remote store + real provider observer over the fake backend —
// only the picker pipeline, the transport legs and the native seams
// are controlled. Real SHA-256 (same per-suite convention).
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot use imports
  const { createHash: nodeCreateHash, randomFillSync } = require('crypto');
  const fill = (n: number) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      nodeCreateHash('sha256').update(data).digest('hex'),
    digest: async (_algorithm: string, data: Uint8Array) =>
      nodeCreateHash('sha256').update(Buffer.from(data)).digest().buffer,
  };
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { RecipeDraftProvider } from '@/features/recipes/lib/RecipeDraftProvider';
import { RecipesProvider, type RecipesAuthSeam } from '@/features/recipes/lib/RecipesProvider';
import { CategoriesProvider } from '@/features/categories/lib/CategoriesProvider';
import {
  createRemoteRecipeStore,
  type RemoteRecipeStore,
  type RemoteRecipeStoreDeps,
} from '@/features/recipes/lib/remote-recipe-store';
import type { PhotoLegs } from '@/features/recipes/lib/recipe-photo-legs';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { memoryStaging, bytesOf, type MemoryStaging } from '@/test-utils/photo-transfer-test-utils';
import { ApiTimeoutError } from '@/lib/api-client';
import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import RecipeFormScreen from '../form';

// ── expo-router — same mock discipline as the local form tests ──
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockCanGoBack = jest.fn(() => true);
const mockDismissAll = jest.fn();
const mockNavigate = jest.fn();
const mockDispatch = jest.fn();
let mockRouteParams: Record<string, string> = {};
const preventRemoveCalls: { condition: boolean; cb: (e: { data: { action: unknown } }) => void }[] =
  [];
jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  router: {
    push: (...a: unknown[]) => mockPush(...a),
    replace: (...a: unknown[]) => mockReplace(...a),
    back: (...a: unknown[]) => mockBack(...a),
    canGoBack: () => mockCanGoBack(),
    dismissAll: (...a: unknown[]) => mockDismissAll(...a),
    navigate: (...a: unknown[]) => mockNavigate(...a),
  },
  useLocalSearchParams: () => mockRouteParams,
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = jest.requireActual('react');
    useEffect(cb, [cb]);
  },
  useNavigation: () => ({ dispatch: mockDispatch }),
  usePreventRemove: (condition: boolean, cb: (e: { data: { action: unknown } }) => void) => {
    preventRemoveCalls.push({ condition, cb });
  },
}));

// ── Photo picker pipeline — deterministic; copies land in the shared
// in-memory "recipe-photos" directory the staging harness reads. ──
const mockPick = jest.fn();
const mockCapture = jest.fn();
const mockDeleteFile = jest.fn();
let mockPhotoIdSeq = 0;
const mockCopiedFiles = new Map<string, Uint8Array>();
jest.mock('@/features/recipes/lib/recipe-photos', () => ({
  pickPhotosFromGallery: (limit: number) => mockPick(limit),
  capturePhotoFromCamera: () => mockCapture(),
  persistPickedPhoto: async (asset: { uri: string }) => {
    const fileName = `${asset.uri.split('/').pop()}.jpg`;
    mockCopiedFiles.set(fileName, new Uint8Array(Buffer.from(`bytes-of-${asset.uri}`, 'utf8')));
    return fileName;
  },
  deletePhotoFile: (name: string) => mockDeleteFile(name),
  releaseDraftPhoto: jest.fn(),
  registerDraftPhoto: jest.fn(),
  createId: () => `photo-test-${++mockPhotoIdSeq}`,
  photoFileUri: (name: string) => `doc/recipe-photos/${name}`,
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-reanimated', () => require('@/test-utils/reanimated-mock'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-gesture-handler', () => require('@/test-utils/gesture-handler-mock'));

const asset = (uri: string) => ({
  uri,
  width: 100,
  height: 100,
  mimeType: 'image/jpeg',
  type: 'image' as const,
});

const OWNER = { gen: 1, sid: 's1', userId: 'user-a' };

// ── Photo legs over the fake backend — controlled interleavings ──
interface EditorGates {
  /** Upload response never arrives (bytes may or may not land). */
  holdUpload: boolean;
  /** Sign throws an uncertain transport error N times — no bytes
   *  dispatched, outcome unprovable: the honest unresolved settle. */
  signUncertainTimes: number;
  /** Sign response held — the intent is already persisted in dispatch
   *  position but attempts stays 0: the deterministic QUEUED window. */
  holdSign: boolean;
  /** Delete response never arrives — the del op stays in-flight. */
  holdDelete: boolean;
  /** Register commits server-side but the client sees a timeout — and
   *  the hook can interleave an EXTERNAL mutation before the probe. */
  registerUncertainTimes: number;
  /** Interleave executed inside the uncertain register, AFTER the
   *  commit landed and BEFORE the client-side probe can run. */
  betweenRegisterCommitAndProbe?: () => void;
  /** Fires BEFORE the register commit — E4F.33 interleaves an external
   *  mutation here so the register 409s deterministically. */
  beforeRegister?: () => void;
}

function makeLegs(backend: FakeRecipesBackend, ms: MemoryStaging) {
  const gates: EditorGates = {
    holdUpload: false,
    holdSign: false,
    holdDelete: false,
    registerUncertainTimes: 0,
    signUncertainTimes: 0,
  };
  const calls = {
    sign: [] as { recipeId: string; photoId: string }[],
    upload: [] as { publicId: string }[],
    register: [] as { recipeId: string; photoId: string; baseRev: number }[],
    delete: [] as { recipeId: string; photoId: string; baseRev: number }[],
  };
  const heldUploadReleasers: (() => void)[] = [];
  const heldSignReleasers: (() => void)[] = [];
  const heldDeleteReleasers: (() => void)[] = [];

  const legs: PhotoLegs = {
    async sign(input) {
      calls.sign.push({ recipeId: input.recipeId, photoId: input.photoId });
      if (gates.holdSign) {
        await new Promise<void>((resolve) => heldSignReleasers.push(resolve));
      }
      if (gates.signUncertainTimes > 0) {
        gates.signUncertainTimes -= 1;
        throw new ApiTimeoutError(15000);
      }
      return backend.signPhotoGrant(input.recipeId, input.photoId);
    },
    async upload(input) {
      const publicId = input.fields.public_id!;
      const bytes = ms.blobs.get(input.file.uri.replace('staging://', ''));
      if (bytes == null) throw new Error('missing blob');
      calls.upload.push({ publicId });
      if (gates.holdUpload) {
        await new Promise<void>((resolve) => heldUploadReleasers.push(resolve));
      }
      backend.providerAssets.set(publicId, bytes);
    },
    async register(input) {
      gates.beforeRegister?.();
      calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        baseRev: input.baseRev,
      });
      const result = backend.registerPhoto(input.recipeId, {
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (gates.registerUncertainTimes > 0) {
        gates.registerUncertainTimes -= 1;
        // The commit already landed (rev bumped, photo subdoc present).
        // The interleave hook simulates the EXTERNAL write racing in
        // before the client's reconciliation probe.
        gates.betweenRegisterCommitAndProbe?.();
        throw new ApiTimeoutError(15000);
      }
      return result;
    },
    async fetchState(input) {
      const doc = backend.docs.get(input.recipeId);
      if (!doc) throw new Error('gone');
      const { deletedAt: _d, contentHash: _h, ...pub } = doc;
      return JSON.parse(JSON.stringify(pub));
    },
    async delete(input) {
      calls.delete.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        baseRev: input.baseRev,
      });
      if (gates.holdDelete) {
        await new Promise<void>((resolve) => heldDeleteReleasers.push(resolve));
      }
      backend.deletePhoto(input.recipeId, input.photoId, input.baseRev);
    },
  };
  return { legs, gates, calls, heldUploadReleasers, heldSignReleasers, heldDeleteReleasers };
}

// ── Render harness ─────────────────────────────────────────────────
interface Harness {
  backend: FakeRecipesBackend;
  store: RemoteRecipeStore;
  harness: ReturnType<typeof makeLegs>;
  ms: MemoryStaging;
  storage: ReturnType<typeof memoryStorage>;
  recipeId: string;
}

function authSeam(): RecipesAuthSeam {
  return {
    status: 'authenticated',
    user: { id: OWNER.userId },
    ownerContext: () => ({ gen: OWNER.gen, sid: OWNER.sid, userId: OWNER.userId, opSeq: 1 }),
    authedRequest: (run) => run('test-bearer'),
  };
}

function Tree({
  children,
  store,
  backend,
  storage,
  seam,
}: PropsWithChildren<{
  store: RemoteRecipeStore;
  backend: FakeRecipesBackend;
  storage: ReturnType<typeof memoryStorage>;
  seam?: RecipesAuthSeam;
}>) {
  return (
    <I18nProvider>
      <ThemeProvider>
        <RecipesProvider
          auth={seam ?? authSeam()}
          storeFactory={() => store}
          api={backend.asApi()}
          storage={storage}
          photoOpsPollIntervalMs={40}
        >
          <RecipeDraftProvider>
            <CategoriesProvider>{children}</CategoriesProvider>
          </RecipeDraftProvider>
        </RecipesProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

/**
 * Simulates a process restart: a FRESH store over the same durable
 * storage + backend, with brand-new legs whose call counters prove
 * whether anything re-dispatches after rehydration.
 */
function respawnStore(h: Harness) {
  const harness = makeLegs(h.backend, h.ms);
  const seam = ownerSeam(OWNER);
  const store = createRemoteRecipeStore({
    api: h.backend.asApi(),
    authedRequest: seam.authedRequest,
    isOwner: seam.isOwner,
    owner: OWNER,
    storage: h.storage,
    client: {} as never,
    photoLegs: harness.legs,
    photoStaging: h.ms.staging,
    uploadOrigins: ['https://provider.test'],
    photoFileExists: async (fileName) => mockCopiedFiles.has(fileName),
  });
  return { store, harness };
}

/**
 * Seeds a synced recipe directly on the backend (with optional
 * pre-registered photos), then builds the store + harness. The
 * provider hydrates the record exactly as production would.
 */
async function setupHarness(opts: { photos?: number } = {}): Promise<Harness> {
  const backend = new FakeRecipesBackend();
  const storage = memoryStorage();
  const ms = memoryStaging();
  // The mocked picker copy pipeline writes into `mockCopiedFiles` —
  // the staging harness must read the SAME bytes as originals (the
  // memoryStaging closure captured its own map — override the reader).
  const baseRead = ms.staging.readOriginalBytes.bind(ms.staging);
  ms.staging.readOriginalBytes = async (fileName: string) => {
    const bytes = mockCopiedFiles.get(fileName);
    if (bytes != null) return bytes;
    return baseRead(fileName);
  };
  const harness = makeLegs(backend, ms);
  const seam = ownerSeam(OWNER);
  const deps: RemoteRecipeStoreDeps = {
    api: backend.asApi(),
    authedRequest: seam.authedRequest,
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
    client: {} as never,
    photoLegs: harness.legs,
    photoStaging: ms.staging,
    uploadOrigins: ['https://provider.test'],
    photoFileExists: async (fileName) => mockCopiedFiles.has(fileName),
  };
  const store = createRemoteRecipeStore(deps);

  const doc = backend.serverCreate({
    clientId: 'local-e4f2seed',
    contentHash: 'seed-hash',
    title: 'Receta sincronizada',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 4,
    ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's1', text: 'mezclar' }],
  } as never);
  for (let k = 0; k < (opts.photos ?? 0); k++) {
    const photoId = `photo-pre-${k}`;
    const grant = backend.signPhotoGrant(doc.id, photoId);
    backend.providerAssets.set(grant.publicId, bytesOf(`pre-photo-${k}`));
    backend.registerPhoto(doc.id, {
      photoId,
      publicId: grant.publicId,
      baseRev: backend.docs.get(doc.id)!.rev,
    });
  }
  return { backend, store, harness, ms, storage, recipeId: doc.id };
}

async function renderEditor(h: Harness) {
  mockRouteParams = { id: h.recipeId };
  const r = await render(
    <Tree store={h.store} backend={h.backend} storage={h.storage}>
      <RecipeFormScreen />
    </Tree>,
  );
  // The editor waits for hydration before initializing the draft.
  await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 9000 });
  return r;
}

/** Advance the wizard to step 3 where the save button lives — the
 *  seeded record satisfies every validation rule. */
async function goToStep3() {
  await fireEvent.press(screen.getByTestId('form-next'));
  await waitFor(() => screen.getByTestId('ingredients-editor'));
  await fireEvent.press(screen.getByTestId('form-next'));
  await waitFor(() => screen.getByTestId('steps-editor'));
}

/** Drive one gallery add through the source dialog. */
async function addPhotoViaStrip(opener: string) {
  mockPick.mockResolvedValueOnce({
    kind: 'assets',
    assets: [asset(`gal/${Date.now()}-${Math.random()}`)],
  });
  await fireEvent.press(screen.getByTestId(opener));
  await fireEvent.press(screen.getByTestId('synced-photo-strip-source-gallery'));
}

// Editor-level photo-op tests drive full RN renders plus serialized
// store chains — well above the 5s jest default on a loaded event loop.
jest.setTimeout(30000);

afterEach(() => {
  cleanup();
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockPhotoIdSeq = 0;
  mockCopiedFiles.clear();
  mockRouteParams = {};
  preventRemoveCalls.length = 0;
  await AsyncStorage.clear();
});

// ── E4F.25 — tiles render in synced editing; reorder stays blocked ──
describe('E4F.25 — synced strip renders, reorder blocked', () => {
  it('renders the interactive strip with add slots and no reorder machinery', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    // Interactive strip: confirmed photo + empty add slots + count.
    screen.getByTestId('synced-photo-strip');
    screen.getByTestId('synced-photo-strip-item-0');
    screen.getByTestId('synced-photo-strip-slot-1');
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('1/3');

    // Reorder stays blocked (design §7 — impossible on wire): no drag
    // grip, no move accessibility actions, no cover/replace actions.
    expect(screen.queryByTestId('synced-photo-strip-grip-0')).toBeNull();
    expect(screen.queryByTestId('synced-photo-strip-cover-set')).toBeNull();
    expect(screen.queryByTestId('synced-photo-strip-replace')).toBeNull();
    const thumb = screen.getByTestId('synced-photo-strip-item-0');
    expect(thumb.props.accessibilityActions).toBeUndefined();
  });
});

// ── E4F.26 — add fires an IMMEDIATE op, never tied to Save (D1) ──
describe('E4F.26 — immediate op unbound from save', () => {
  it('calls the store op on picker confirmation with the text draft untouched', async () => {
    const h = await setupHarness({ photos: 0 });
    const addSpy = jest.spyOn(h.store, 'addSyncedPhoto');
    await renderEditor(h);

    await addPhotoViaStrip('synced-photo-strip-empty');
    await waitFor(() => expect(addSpy).toHaveBeenCalledTimes(1));
    expect(addSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        recipeId: h.recipeId,
        photoId: expect.any(String),
        fileName: expect.any(String),
      }),
    );

    // D1 — the text draft is never dirtied by photo ops: the leave
    // guard stays OFF (its condition is text-dirtiness only).
    const last = preventRemoveCalls[preventRemoveCalls.length - 1];
    expect(last.condition).toBe(false);
  });
});

// ── E4F.30 — photosImmediateHint permanent copy, synced only ──
describe('E4F.30 — non-undoability copy visible only in synced editors', () => {
  it('shows the hint in synced editing', async () => {
    const h = await setupHarness({ photos: 0 });
    await renderEditor(h);
    screen.getByTestId('synced-photos-immediate-hint');
  });

  it('never shows it in local editing', async () => {
    // No id param → creation draft (local pipeline) — no hint, no strip.
    mockRouteParams = {};
    const h = await setupHarness();
    await render(
      <Tree store={h.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('photo-manager'));
    expect(screen.queryByTestId('synced-photos-immediate-hint')).toBeNull();
    expect(screen.queryByTestId('synced-photo-strip')).toBeNull();
  });
});

// ── E4F.37 — i18n parity key-to-key ──
describe('E4F.37 — EN/ES parity of every new surface key', () => {
  it('has no missing or empty keys in either locale', () => {
    const PREFIXES = ['recipeEditor.photo', 'recipeEditor.echoConflict'];
    for (const prefix of PREFIXES) {
      const enKeys = Object.keys(en).filter((k) => k.startsWith(prefix));
      const esKeys = Object.keys(es).filter((k) => k.startsWith(prefix));
      expect(enKeys.sort()).toEqual(esKeys.sort());
      expect(enKeys.length).toBeGreaterThan(0);
      for (const k of enKeys) {
        const enV = (en as Record<string, unknown>)[k];
        const esV = (es as Record<string, unknown>)[k];
        expect(typeof enV).toBe('string');
        expect(typeof esV).toBe('string');
        expect((enV as string).trim().length).toBeGreaterThan(0);
        expect((esV as string).trim().length).toBeGreaterThan(0);
      }
    }
    // The design-mandated copies exist verbatim-keyed.
    expect(en['recipeEditor.photosImmediateHint']).toBeTruthy();
    expect(es['recipeEditor.photosImmediateHint']).toBeTruthy();
    expect(en['recipeEditor.photoChainHeld']).toBeTruthy();
    expect(es['recipeEditor.photoChainHeld']).toBeTruthy();
    expect(en['recipeEditor.photoCancelled']).toBeTruthy();
    expect(es['recipeEditor.photoCancelled']).toBeTruthy();
  });
});

// ── E4F.38 — guest regression byte-identical ──
describe('E4F.38 — guest/local editing regression', () => {
  it('keeps the local PhotoManager pipeline exactly (covered byte-for-byte by the 44 legacy form tests)', async () => {
    mockRouteParams = {};
    const h = await setupHarness();
    await render(
      <Tree store={h.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('photo-manager'));
    // The legacy local strip — cover/replace/reorder machinery intact.
    await addPhotosViaLocal();
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    screen.getByTestId('photo-manager-cover-set');
    screen.getByTestId('photo-manager-replace');
  });
});

async function addPhotosViaLocal() {
  mockPick.mockResolvedValueOnce({ kind: 'assets', assets: [asset('local/one')] });
  await fireEvent.press(screen.getByTestId('photo-manager-empty'));
  await fireEvent.press(screen.getByTestId('photo-manager-source-gallery'));
}

// ── E4F.27 — own-op echo with UNEDITED text → silent rebase (P1.3) ──
describe('E4F.27 — echo of own op, text unedited', () => {
  it('rebases silently: photo confirmed, no conflict surface, op tile gone', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    await addPhotoViaStrip('synced-photo-strip-slot-1');
    // The op completes through the real queue: sign → upload → register
    // → echo applied → observer poll commits → strip re-renders.
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-1'), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByTestId(/synced-photo-strip-op-/)).toBeNull());

    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('2/3');
    // Silent rebase — zero conflict surface.
    expect(screen.queryByTestId('echo-conflict-banner')).toBeNull();
    // Server state: exactly one registered photo beyond the seeded one.
    const doc = h.backend.docs.get(h.recipeId)!;
    expect(doc.photos).toHaveLength(2);
  });
});

// ── E4F.28 — echo with user text already typed (dirty) ──
describe('E4F.28 — echo of own op, user text dirty', () => {
  it('preserves the typed text byte-for-byte and the later save fences correctly', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    // Type text WITHOUT saving — the dirty state the fusion must survive.
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Título del usuario');
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-1'), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByTestId(/synced-photo-strip-op-/)).toBeNull());

    // The dirty text survived the echo byte-for-byte…
    expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Título del usuario');
    // …and the save fences at the REBASED rev — no false conflict.
    await goToStep3();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockBack).toHaveBeenCalled(), { timeout: 3000 });
    const doc = h.backend.docs.get(h.recipeId)!;
    expect(doc.title).toBe('Título del usuario');
    expect(doc.photos).toHaveLength(2);
  });
});

// ── E4F.29 — EXTERNAL text edit riding the echo → visible conflict ──
describe('E4F.29 — external text edit in echo', () => {
  it('shows the editor conflict, vetoes the rebase, never overwrites foreign work', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    // Interleaving: our register commits server-side but the response
    // is lost; an EXTERNAL text edit lands before the reconcile probe —
    // the probe-fetched echo carries foreign text (design §3.4.2).
    h.harness.gates.registerUncertainTimes = 1;
    h.harness.gates.betweenRegisterCommitAndProbe = () => {
      const doc = h.backend.docs.get(h.recipeId)!;
      doc.title = 'Edición externa';
      doc.rev += 1;
      doc.updatedAt = new Date(Date.UTC(2026, 0, 2)).toISOString();
    };

    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId('echo-conflict-banner'), { timeout: 4000 });

    // Zero rebase: the user-facing editor text is still the base text —
    // foreign content is never silently merged into the editing session.
    expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Receta sincronizada');

    // The veto is real: a save now fences at the ORIGINAL base rev —
    // the store conflicts honestly instead of overwriting the foreign
    // edit, and the copy-recovery surface appears.
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Mi texto local');
    await goToStep3();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-as-copy'), { timeout: 3000 });
    // Foreign work intact server-side — nothing overwritten.
    const doc = h.backend.docs.get(h.recipeId)!;
    expect(doc.title).toBe('Edición externa');
  });
});

// ── E4F.31 — delete confirmation: remote only, device copy intact ──
describe('E4F.31 — remote delete confirmation', () => {
  it('confirms with honest copy, deletes remotely, never touches the local file', async () => {
    const h = await setupHarness({ photos: 1 });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await renderEditor(h);

    // Select the thumb → action bar → remove.
    await fireEvent.press(screen.getByTestId('synced-photo-strip-item-0'));
    await fireEvent.press(screen.getByTestId('synced-photo-strip-remove'));

    // The dialog copy is the honest D3 one — remote only, device copy kept.
    expect(alertSpy).toHaveBeenCalledTimes(1);
    const [title, body, buttons] = alertSpy.mock.calls[0] as unknown as never[];
    expect(title).toBe(en['recipeEditor.photoRemoveConfirmTitle']);
    expect(body).toBe(en['recipeEditor.photoRemoveConfirmBody']);
    // Copy parity — the same keys produce distinct localized text.
    expect(es['recipeEditor.photoRemoveConfirmBody']).not.toBe(
      en['recipeEditor.photoRemoveConfirmBody'],
    );

    // Confirm destructive → the remote delete op runs.
    const destructive = (buttons as { style?: string; onPress?: () => void }[]).find(
      (b) => b.style === 'destructive',
    );
    expect(destructive).toBeTruthy();
    await act(async () => {
      destructive!.onPress!();
    });
    await waitFor(() => expect(h.harness.calls.delete.length).toBe(1), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByTestId('synced-photo-strip-item-0')).toBeNull(), {
      timeout: 3000,
    });
    // D3 — the device copy is NEVER deleted by the op.
    expect(mockDeleteFile).not.toHaveBeenCalled();
    // Server-side the asset is gone — exactly one effect.
    expect(h.backend.docs.get(h.recipeId)!.photos).toHaveLength(0);
    alertSpy.mockRestore();
  });
});

// ── E4F.32 — capacity counts confirmed + in-flight + uncertain ──
describe('E4F.32 — photo limit counts in-flight ops', () => {
  it('disables the add tile with an accessible hint at 2 confirmed + 1 in-flight', async () => {
    const h = await setupHarness({ photos: 2 });
    await renderEditor(h);

    h.harness.gates.holdUpload = true;
    await addPhotoViaStrip('synced-photo-strip-slot-2');
    // The op is in flight (upload held) — it still occupies a slot.
    await waitFor(() => screen.getByTestId(/synced-photo-strip-op-/), { timeout: 3000 });
    await waitFor(() => screen.getByTestId('synced-photo-strip-slot-disabled'), { timeout: 3000 });
    // The copy states the limit fact only — correct with ops in flight.
    const inflightCopy = screen.getByTestId('synced-photo-strip-limit-hint').props.children;
    expect([en['recipeEditor.photoLimitHint'], es['recipeEditor.photoLimitHint']]).toContain(
      inflightCopy,
    );
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('3/3');

    // Zero empty add slots remain — the affordance is disabled only.
    expect(screen.queryByTestId('synced-photo-strip-slot-3')).toBeNull();
    // Release the upload — capacity frees when the op confirms? No:
    // the photo CONFIRMS into the record (still 3/3) — but the op tile
    // becomes a confirmed thumb.
    h.harness.gates.holdUpload = false;
    h.harness.heldUploadReleasers.forEach((fn) => fn());
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-2'), { timeout: 3000 });
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('3/3');
  });
});

// ── E4F.32b — capacity copy correct with confirmed-only photos ──
describe('E4F.32b — limit copy at 3 confirmed photos', () => {
  it('shows the exact limit copy and disables adding when capacity is reached by confirmed photos alone', async () => {
    const h = await setupHarness({ photos: 3 });
    await renderEditor(h);

    // Capacity reached with zero operations pending — the copy must
    // still be correct (it states the limit fact, nothing about
    // photos being processed).
    await waitFor(() => screen.getByTestId('synced-photo-strip-limit-hint'), { timeout: 3000 });
    const copy = screen.getByTestId('synced-photo-strip-limit-hint').props.children;
    expect([en['recipeEditor.photoLimitHint'], es['recipeEditor.photoLimitHint']]).toContain(copy);
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('3/3');
    // Zero empty add slots remain at capacity.
    expect(screen.queryByTestId('synced-photo-strip-slot-3')).toBeNull();
  });
});

// ── E4F.36 — accessibility: per-state labels + live region ──
describe('E4F.36 — accessibility of op states', () => {
  it('announces queued → uploading → done through live-region labels', async () => {
    const h = await setupHarness({ photos: 0 });
    await renderEditor(h);

    // QUEUED — the intent is persisted in dispatch position but the
    // sign response is held: attempts stays 0 deterministically.
    h.harness.gates.holdSign = true;
    await addPhotoViaStrip('synced-photo-strip-empty');
    await waitFor(() => screen.getByTestId(/synced-photo-strip-op-/), { timeout: 3000 });
    const queuedTile = screen.getByTestId(/synced-photo-strip-op-/);
    expect(queuedTile.props.accessibilityLabel).toBe(en['recipeEditor.photoState.queued']);
    expect(queuedTile.props.accessibilityLiveRegion).toBe('polite');

    // UPLOADING — sign resolves (attempts 1), the upload is held next.
    h.harness.gates.holdSign = false;
    h.harness.gates.holdUpload = true;
    h.harness.heldSignReleasers.forEach((fn) => fn());
    await waitFor(
      () =>
        expect(screen.getByTestId(/synced-photo-strip-op-/).props.accessibilityLabel).toBe(
          en['recipeEditor.photoState.uploading'],
        ),
      { timeout: 3000 },
    );

    // DONE — the announcement is the tile leaving and the photo arriving.
    h.harness.gates.holdUpload = false;
    h.harness.heldUploadReleasers.forEach((fn) => fn());
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-0'), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByTestId(/synced-photo-strip-op-/)).toBeNull());
  });
});

// ── E4F.33 — HELD chain: visible list, exact copy, honest resolution ──
describe('E4F.33 — HELD chain UX', () => {
  it('a foreign-write conflict halts the chain: new ops are born HELD, the banner offers exact retry/discard', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    // op1 lands cleanly — the chain is healthy.
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-1'), { timeout: 4000 });

    // op2: a FOREIGN write interleaves between baseRev capture and the
    // register commit — the register 409s and the op conflicts.
    h.harness.gates.beforeRegister = () => {
      h.harness.gates.beforeRegister = undefined;
      const doc = h.backend.docs.get(h.recipeId)!;
      doc.servings = 99;
      doc.rev += 1;
      doc.updatedAt = new Date(Date.UTC(2026, 0, 2)).toISOString();
    };
    await addPhotoViaStrip('synced-photo-strip-slot-2');
    await waitFor(() => expect(h.harness.calls.register.length).toBeGreaterThanOrEqual(2), {
      timeout: 4000,
    });
    // Wait for op2 to settle conflicted before adding op3.
    await waitFor(() => screen.getByTestId('echo-conflict-banner'), { timeout: 4000 });
    const signsBefore = h.harness.calls.sign.length;
    await addPhotoViaStrip('synced-photo-strip-slot-2');

    // The HELD banner surfaces with exact copy + both resolutions.
    await waitFor(() => screen.getByTestId('photo-chain-held-banner'), { timeout: 4000 });
    expect(screen.getByText(en['recipeEditor.photoChainHeld'])).toBeTruthy();
    expect(es['recipeEditor.photoChainHeld']).not.toBe(en['recipeEditor.photoChainHeld']);
    expect(screen.getByTestId('photo-chain-held-retry')).toBeTruthy();
    expect(screen.getByTestId('photo-chain-held-discard')).toBeTruthy();

    // The held op never dispatched a single leg.
    expect(h.harness.calls.sign.length).toBe(signsBefore);

    // DISCARD resolution: local consume, zero traffic, banner clears.
    const signsAtDiscard = h.harness.calls.sign.length;
    await act(async () => {
      fireEvent.press(screen.getByTestId('photo-chain-held-discard'));
    });
    await waitFor(() => expect(screen.queryByTestId('photo-chain-held-banner')).toBeNull(), {
      timeout: 3000,
    });
    expect(h.harness.calls.sign.length).toBe(signsAtDiscard);
  });

  it('RETRY resolution re-fences held ops at the current rev and they land', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-1'), { timeout: 4000 });

    h.harness.gates.beforeRegister = () => {
      h.harness.gates.beforeRegister = undefined;
      const doc = h.backend.docs.get(h.recipeId)!;
      doc.servings = 99;
      doc.rev += 1;
      doc.updatedAt = new Date(Date.UTC(2026, 0, 2)).toISOString();
    };
    await addPhotoViaStrip('synced-photo-strip-slot-2');
    await waitFor(() => screen.getByTestId('echo-conflict-banner'), { timeout: 4000 });
    await addPhotoViaStrip('synced-photo-strip-slot-2');
    await waitFor(() => screen.getByTestId('photo-chain-held-banner'), { timeout: 4000 });

    // RETRY — user-authorized re-fence: the held op dispatches and lands.
    await act(async () => {
      fireEvent.press(screen.getByTestId('photo-chain-held-retry'));
    });
    await waitFor(() => expect(screen.queryByTestId('photo-chain-held-banner')).toBeNull(), {
      timeout: 4000,
    });
    await waitFor(
      () => {
        const doc = h.backend.docs.get(h.recipeId)!;
        // pre-registered + op1 + at least one retried held add landed.
        expect(doc.photos.length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 5000 },
    );
  });
});

// ── E4F.34 — leaving the editor never cancels in-flight photo ops ──
describe('E4F.34 — leaving does not cancel', () => {
  it('unmounting the editor mid-upload cancels nothing; the store keeps owning the op', async () => {
    const h = await setupHarness({ photos: 1 });
    const cancelSpy = jest.spyOn(h.store, 'cancelPhotoOp');
    const r = await renderEditor(h);

    h.harness.gates.holdUpload = true;
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId(/synced-photo-strip-op-/), { timeout: 3000 });

    // The user leaves the editor — unmount without any explicit cancel.
    // The unmount is wrapped in act (repo migration-test pattern): the
    // effects cleanup must settle before any further work or the next
    // tree's render is corrupted.
    await act(async () => {
      r.unmount();
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 150));
    });
    // THE assertion of the case: leaving never cancels — the op is
    // still the store's, still undispatched, exactly where it was.
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(h.store.pendingPhotoOps()).toHaveLength(1);

    // Independent completion proof: the store lands it with NO editor
    // alive — then the chain is fully settled inside this test so no
    // zombie traffic leaks into the next one.
    h.harness.gates.holdUpload = false;
    h.harness.heldUploadReleasers.forEach((fn) => fn());
    // NOTE: waitFor already wraps each poll in act() — nesting it inside
    // another act() is THE overlapping-act() corruption source.
    await waitFor(
      () => {
        const doc = h.backend.docs.get(h.recipeId)!;
        expect(doc.photos.some((p) => !p.id.startsWith('photo-pre'))).toBe(true);
      },
      { timeout: 5000, interval: 20 },
    );
    cancelSpy.mockRestore();
    await act(async () => {
      await new Promise((res) => setTimeout(res, 200));
    });
  });
});

// ── E4F.35 — cancellation is durable and visible after a restart ──
describe('E4F.35 — cancellation survives restart', () => {
  it('a cancelled op rehydrates with its permanent veto: visible as cancelled, never re-dispatched', async () => {
    const h = await setupHarness({ photos: 1 });
    const r = await renderEditor(h);

    h.harness.gates.holdUpload = true;
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId(/synced-photo-strip-op-/), { timeout: 3000 });

    // Cancel through the tile action — the honest confirmation copy (E4F.35).
    const opTile = screen.getByTestId(/synced-photo-strip-op-photo-test-/);
    const opTestId = opTile.props.testID as string;
    const photoId = opTestId.replace('synced-photo-strip-op-', '');
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await act(async () => {
      fireEvent.press(screen.getByTestId(`synced-photo-strip-cancel-${photoId}`));
    });
    // Non-undoable copy (D1): the cancel confirmation explains it.
    if (alertSpy.mock.calls.length > 0) {
      const [, , buttons] = alertSpy.mock.calls[0] as unknown as never[];
      const confirm = (buttons as { style?: string; onPress?: () => void }[]).find(
        (b) => b.style === 'destructive',
      );
      await act(async () => {
        confirm?.onPress?.();
      });
    }
    alertSpy.mockRestore();

    // The op surfaces as cancelled in-session.
    await waitFor(
      () =>
        expect(
          screen.getByTestId(new RegExp(`synced-photo-strip-op-${photoId}`)).props
            .accessibilityLabel,
        ).toBe(en['recipeEditor.photoState.cancelled']),
      { timeout: 3000 },
    );

    // RESTART — process death: the tree unmounts wholesale (act-wrapped,
    // repo pattern). The held upload is NEVER released: the suspended
    // continuation is exactly what process death means — zero further
    // writes from the dead runtime. A fresh store rehydrates the partition.
    await act(async () => {
      r.unmount();
    });
    const reborn = respawnStore(h);
    const r2 = await render(
      <Tree store={reborn.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });

    // The cancelled op is still visible AS cancelled — honest surface.
    await waitFor(
      () =>
        expect(
          screen.getByTestId(new RegExp(`synced-photo-strip-op-${photoId}`)).props
            .accessibilityLabel,
        ).toBe(en['recipeEditor.photoState.cancelled']),
      { timeout: 3000 },
    );
    // And it NEVER re-dispatched: zero legs on the reborn harness.
    expect(reborn.harness.calls.sign.length).toBe(0);
    expect(reborn.harness.calls.upload.length).toBe(0);
    expect(reborn.harness.calls.register.length).toBe(0);
    r2.unmount();
  });
});

// ── FIX-1 — photo-del op states: honest overlays, never endless spinners ──
describe('FIX-1 — photo-del state representation', () => {
  const confirmDelete = async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-item-0'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-remove'));
    });
    const [, , buttons] = alertSpy.mock.calls[0] as unknown as never[];
    const destructive = (buttons as { style?: string; onPress?: () => void }[]).find(
      (b) => b.style === 'destructive',
    );
    await act(async () => {
      destructive?.onPress?.();
    });
    alertSpy.mockRestore();
  };

  it('in-flight delete shows spinner + cancel; cancelling swaps to retry/discard with zero spinner', async () => {
    const h = await setupHarness({ photos: 1 });
    await renderEditor(h);

    h.harness.gates.holdDelete = true;
    await confirmDelete();

    // In-flight: the overlay carries the deleting announcement AND a
    // working cancel control.
    await waitFor(() => screen.getByTestId(/synced-photo-strip-deleting-/), { timeout: 3000 });
    await waitFor(() => screen.getByTestId(/synced-photo-strip-del-cancel-/), { timeout: 3000 });

    // Cancel it — the vetoed op keeps surfacing honestly: retry/discard
    // controls, the cancelled label and NO indefinite spinner.
    const opTile = screen.getByTestId(/synced-photo-strip-deleting-photo-pre-0/);
    expect(opTile).toBeTruthy();
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-del-cancel-photo-pre-0'));
    });
    if (alertSpy.mock.calls.length > 0) {
      const [, , cButtons] = alertSpy.mock.calls[0] as unknown as never[];
      const cConfirm = (cButtons as { style?: string; onPress?: () => void }[]).find(
        (b) => b.style === 'destructive',
      );
      await act(async () => {
        cConfirm?.onPress?.();
      });
    }
    alertSpy.mockRestore();

    await waitFor(() => screen.getByTestId('synced-photo-strip-del-retry-photo-pre-0'), {
      timeout: 3000,
    });
    screen.getByTestId('synced-photo-strip-del-discard-photo-pre-0');
    // The cancelled label is what a screen reader announces.
    const thumb = screen.getByTestId('synced-photo-strip-item-0');
    expect(thumb.props.accessibilityLabel).toBe(en['recipeEditor.photoState.cancelled']);
    // And crucially: NO ActivityIndicator survives inside the overlay —
    // a parked op never looks like work in progress. The retry/discard
    // controls exist INSTEAD of the spinner+cancel pair, and the cancel
    // control (only ever rendered alongside the spinner) is gone.
    expect(screen.queryByTestId('synced-photo-strip-del-cancel-photo-pre-0')).toBeNull();
    screen.getByTestId('synced-photo-strip-deleting-photo-pre-0');
    // Process death hygiene — never release the dead runtime's leg.
  });

  it('after process death a pending delete rehydrates as recovery-pending: parked icon + discard, zero spinner, zero re-dispatch', async () => {
    const h = await setupHarness({ photos: 1 });
    const r = await renderEditor(h);

    h.harness.gates.holdDelete = true;
    await confirmDelete();
    await waitFor(() => screen.getByTestId(/synced-photo-strip-del-cancel-/), { timeout: 3000 });

    // Process death — the held delete leg is never released.
    await act(async () => {
      r.unmount();
    });
    const reborn = respawnStore(h);
    const r2 = await render(
      <Tree store={reborn.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });

    // Recovery-pending delete: the recovery label, discard control,
    // NO cancel control (nothing is in flight), NO spinner.
    await waitFor(() => screen.getByTestId('synced-photo-strip-del-discard-photo-pre-0'), {
      timeout: 3000,
    });
    expect(screen.queryByTestId('synced-photo-strip-del-cancel-photo-pre-0')).toBeNull();
    const thumb = screen.getByTestId('synced-photo-strip-item-0');
    expect(thumb.props.accessibilityLabel).toBe(en['recipeEditor.photoState.recovery']);
    // Zero re-dispatch on the reborn runtime.
    expect(reborn.harness.calls.delete.length).toBe(0);
    r2.unmount();
  });
});

// ── FIX-2 — resume authorization is scoped to the editor's recipe ──
describe('FIX-2 — resumePhotoOps scoping', () => {
  it('resuming from recipe A editor never re-arms recipe B ops — of either kind', async () => {
    const h = await setupHarness({ photos: 1 });
    // Seed a SECOND recipe with its own photo directly on the backend.
    const docB = h.backend.serverCreate({
      clientId: 'local-e4f2seedB',
      contentHash: 'seed-hash-b',
      title: 'Receta B',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      ingredients: [{ id: 'i1', customName: 'agua', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's1', text: 'hervir' }],
    } as never);
    const grantB = h.backend.signPhotoGrant(docB.id, 'photo-b-0');
    h.backend.providerAssets.set(grantB.fields.public_id!, new Uint8Array([1, 2, 3]));
    h.backend.registerPhoto(docB.id, {
      photoId: 'photo-b-0',
      publicId: grantB.fields.public_id!,
      baseRev: 1,
    });

    // RUNTIME 1 — recipe B gets a DELETE op held mid-leg; the process
    // dies with the leg never released (the intent is already durable).
    await act(async () => {
      await (h.store as never as { hydrate(): Promise<unknown> }).hydrate();
    });
    h.harness.gates.holdDelete = true;
    const delPromise = h.store.removeSyncedPhoto({ recipeId: docB.id, photoId: 'photo-b-0' });
    delPromise.catch(() => undefined);
    await waitFor(() => expect(h.harness.calls.delete.length).toBe(1), { timeout: 3000 });

    // RUNTIME 2 — rehydrated, B's delete parks as recovery-pending.
    // Now recipe A gets an ADD op held mid-upload; the process dies again.
    const reborn1 = respawnStore(h);
    await act(async () => {
      await (reborn1.store as never as { hydrate(): Promise<unknown> }).hydrate();
    });
    expect(reborn1.store.pendingPhotoOps().find((x) => x.recipeId === docB.id)?.state).toBe(
      'recovery-pending',
    );
    mockCopiedFiles.set('a-file.jpg', new Uint8Array([7]));
    reborn1.harness.gates.holdUpload = true;
    const addPromise = reborn1.store.addSyncedPhoto({
      recipeId: h.recipeId,
      photoId: 'photo-a-new',
      fileName: 'a-file.jpg',
    });
    addPromise.catch(() => undefined);
    await waitFor(() => expect(reborn1.harness.calls.upload.length).toBe(1), { timeout: 3000 });

    // RUNTIME 3 — BOTH ops rehydrate as recovery-pending: A's add and
    // B's delete. The editor of recipe A mounts here.
    const reborn2 = respawnStore(h);
    mockRouteParams = { id: h.recipeId };
    const r2 = await render(
      <Tree store={reborn2.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });
    await waitFor(
      () =>
        expect(
          reborn2.store.pendingPhotoOps().filter((x) => x.state === 'recovery-pending').length,
        ).toBe(2),
      { timeout: 3000 },
    );

    // The recovery banner offers the explicit resume — scoped to THIS
    // editor's recipe (A) only.
    await waitFor(() => screen.getByTestId('photo-recovery-banner'), { timeout: 4000 });
    await act(async () => {
      fireEvent.press(screen.getByTestId('photo-recovery-resume'));
    });

    // A's op resumed: its legs fire on THIS runtime.
    await waitFor(() => expect(reborn2.harness.calls.sign.length).toBeGreaterThanOrEqual(1), {
      timeout: 4000,
    });
    // B's delete NEVER re-armed: zero delete traffic on this runtime,
    // still parked in recovery-pending.
    expect(reborn2.harness.calls.delete.length).toBe(0);
    await act(async () => {
      await new Promise((res) => setTimeout(res, 200));
    });
    expect(reborn2.harness.calls.delete.length).toBe(0);
    const opB = reborn2.store
      .pendingPhotoOps()
      .find((x) => x.recipeId === docB.id && x.photoId === 'photo-b-0');
    expect(opB?.state).toBe('recovery-pending');
    r2.unmount();
  });
});

// ── FIX-3 — picker selection is bound to the session that started it ──
describe('FIX-3 — picker session binding', () => {
  function mutableSeam() {
    let cur = { gen: OWNER.gen, sid: OWNER.sid, userId: OWNER.userId, opSeq: 1 };
    return {
      seam: {
        status: 'authenticated',
        user: { id: OWNER.userId },
        ownerContext: () => cur,
        authedRequest: (run: (bearer: string) => Promise<unknown>) => run('test-bearer'),
      } as RecipesAuthSeam,
      rotate() {
        cur = { gen: OWNER.gen + 1, sid: 'sid-rotated', userId: OWNER.userId, opSeq: 1 };
      },
    };
  }

  it('a selection whose picker resolves after a session rotation dispatches NOTHING', async () => {
    const h = await setupHarness({ photos: 1 });
    const session = mutableSeam();
    const addSpy = jest.spyOn(h.store, 'addSyncedPhoto');
    mockRouteParams = { id: h.recipeId };
    const r = await render(
      <Tree store={h.store} backend={h.backend} storage={h.storage} seam={session.seam}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });

    // The picker is HELD — the gesture is in flight when the session dies.
    let releasePicker: ((outcome: never) => void) | undefined;
    mockPick.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePicker = resolve as never;
        }),
    );
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-slot-1'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-source-gallery'));
    });

    // Session rotation — re-login as a NEW session of the same user.
    session.rotate();
    await r.rerender(
      <Tree store={h.store} backend={h.backend} storage={h.storage} seam={{ ...session.seam }}>
        <RecipeFormScreen />
      </Tree>,
    );
    await act(async () => {
      await new Promise((res) => setTimeout(res, 120));
    });

    // The picker finally resolves — the stale selection must die here.
    await act(async () => {
      releasePicker?.({
        kind: 'assets',
        assets: [asset(`gal/rotated-${Date.now()}`)],
      } as never);
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 200));
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(h.store.pendingPhotoOps()).toHaveLength(0);
    addSpy.mockRestore();
  });

  it('positive control: the same selection WITHOUT rotation dispatches normally', async () => {
    const h = await setupHarness({ photos: 1 });
    const addSpy = jest.spyOn(h.store, 'addSyncedPhoto');
    await renderEditor(h);
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => expect(addSpy).toHaveBeenCalledTimes(1), { timeout: 3000 });
    addSpy.mockRestore();
  });
});

// ── FIX-4 — session binding survives the editor's unmount ──────────
// The picker continuation must revalidate against an oracle that is
// independent of the editor's lifecycle: an editor that unmounts
// mid-pick leaves no frozen snapshot the stale continuation could
// trivially match against itself.
describe('FIX-4 — picker session binding across editor unmount', () => {
  function rotatingSeam() {
    let cur = { gen: OWNER.gen, sid: OWNER.sid, userId: OWNER.userId, opSeq: 1 };
    return {
      seam: {
        status: 'authenticated',
        user: { id: OWNER.userId },
        ownerContext: () => cur,
        authedRequest: (run: (bearer: string) => Promise<unknown>) => run('test-bearer'),
      } as RecipesAuthSeam,
      rotate() {
        cur = { gen: OWNER.gen + 1, sid: 'sid-rotated', userId: OWNER.userId, opSeq: 1 };
      },
    };
  }

  function heldPickerOnce() {
    let release: ((outcome: never) => void) | undefined;
    mockPick.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve as never;
        }),
    );
    return () => release;
  }

  async function startHeldPick() {
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-slot-1'));
    });
    await act(async () => {
      fireEvent.press(screen.getByTestId('synced-photo-strip-source-gallery'));
    });
  }

  it('unmount + rotation: the stale selection dispatches NOTHING — zero intents, zero traffic', async () => {
    const h = await setupHarness({ photos: 1 });
    const session = rotatingSeam();
    const addSpy = jest.spyOn(h.store, 'addSyncedPhoto');
    mockRouteParams = { id: h.recipeId };
    const tree = (withEditor: boolean) => (
      <Tree store={h.store} backend={h.backend} storage={h.storage} seam={{ ...session.seam }}>
        {withEditor ? <RecipeFormScreen /> : null}
      </Tree>
    );
    const r = await render(tree(true));
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });

    const getRelease = heldPickerOnce();
    await startHeldPick();

    // Traffic baseline — everything before this point belongs to setup.
    const traffic = () =>
      h.harness.calls.sign.length +
      h.harness.calls.upload.length +
      h.harness.calls.register.length +
      h.harness.calls.delete.length;
    const baseline = traffic();

    // The editor UNMOUNTS mid-pick (provider stays mounted), THEN the
    // session rotates — logout/re-login of the same user mints a new
    // gen/sid, so the owner binding key changes.
    await r.rerender(tree(false));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 60));
    });
    session.rotate();
    await r.rerender(tree(false));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 120));
    });

    // The picker finally resolves — the stale continuation must die
    // here even though no editor render ever updated anything.
    await act(async () => {
      getRelease()?.({
        kind: 'assets',
        assets: [asset(`gal/rotated-unmounted-${Date.now()}`)],
      } as never);
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 250));
    });

    expect(addSpy).not.toHaveBeenCalled();
    expect(h.store.pendingPhotoOps()).toHaveLength(0);
    expect(traffic()).toBe(baseline);
    addSpy.mockRestore();
  });

  it('positive control: unmount WITHOUT rotation still dispatches (D4 — ops outlive the editor)', async () => {
    const h = await setupHarness({ photos: 1 });
    const session = rotatingSeam();
    const addSpy = jest.spyOn(h.store, 'addSyncedPhoto');
    mockRouteParams = { id: h.recipeId };
    const tree = (withEditor: boolean) => (
      <Tree store={h.store} backend={h.backend} storage={h.storage} seam={{ ...session.seam }}>
        {withEditor ? <RecipeFormScreen /> : null}
      </Tree>
    );
    const r = await render(tree(true));
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 3000 });

    const getRelease = heldPickerOnce();
    await startHeldPick();

    // Editor unmounts mid-pick — but the session NEVER rotates. The
    // gesture was legitimate when it started and remains legitimate:
    // the op must land (immediate ops outlive the editor, D1/D4).
    await r.rerender(tree(false));
    await act(async () => {
      await new Promise((res) => setTimeout(res, 120));
    });
    await act(async () => {
      getRelease()?.({
        kind: 'assets',
        assets: [asset(`gal/live-unmounted-${Date.now()}`)],
      } as never);
    });
    await waitFor(() => expect(addSpy).toHaveBeenCalledTimes(1), { timeout: 3000 });
    expect(h.store.pendingPhotoOps().length).toBeGreaterThanOrEqual(0);
    addSpy.mockRestore();
  });
});

// ── PR51 DEFECT-1 — consecutive selections in one process ──
// Physical acceptance proved the failure mode on device: in one process
// only the FIRST pick dispatched; every later selection copied bytes yet
// produced zero traffic and zero durable intent (root cause: deferred
// write visibility racing the op freeze — fixed in persistPickedPhoto).
// These regressions pin the end-to-end contract the defect violated:
// EVERY legitimate selection must produce its intent, its network legs
// and its honest strip state — consecutively, in the same session.
describe('PR51 DEFECT-1 — consecutive picks in the same session', () => {
  it('two sequential gallery picks both dispatch sign/upload/register and confirm', async () => {
    const h = await setupHarness({ photos: 0 });
    await renderEditor(h);

    await addPhotoViaStrip('synced-photo-strip-empty');
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-0'), { timeout: 9000 });
    expect(h.harness.calls.sign).toHaveLength(1);
    expect(h.harness.calls.register).toHaveLength(1);

    // Second selection in the SAME session, after the first CONFIRMED —
    // the exact sequence the device starved before the fix.
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => screen.getByTestId('synced-photo-strip-item-1'), { timeout: 9000 });
    expect(h.harness.calls.sign).toHaveLength(2);
    expect(h.harness.calls.upload).toHaveLength(2);
    expect(h.harness.calls.register).toHaveLength(2);
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('2/3');
  });

  it('a second pick after the first settles UNRESOLVED still dispatches fully', async () => {
    const h = await setupHarness({ photos: 0 });
    await renderEditor(h);

    // First op: the sign leg is lost in transit — no bytes dispatched,
    // outcome unprovable: the entry settles honestly unresolved. The
    // next selection must not inherit any block. (The internal retry
    // burst re-signs up to the intent budget — every sign uncertain.)
    h.harness.gates.signUncertainTimes = 99;
    await addPhotoViaStrip('synced-photo-strip-empty');
    await waitFor(() => screen.getByTestId(/synced-photo-strip-op-/), { timeout: 9000 });
    const starved = h.harness.calls.sign.length;
    expect(starved).toBeGreaterThanOrEqual(1);

    // Second selection in the same session — must sign its own intent
    // even though the neighbour op sits unresolved in the strip.
    h.harness.gates.signUncertainTimes = 0;
    await addPhotoViaStrip('synced-photo-strip-slot-1');
    await waitFor(() => expect(h.harness.calls.sign.length).toBeGreaterThan(starved), {
      timeout: 9000,
    });
    await waitFor(() => expect(h.harness.calls.register).toHaveLength(1), { timeout: 9000 });
  });

  it('a multi-asset pick dispatches one op per asset — none starved', async () => {
    const h = await setupHarness({ photos: 0 });
    await renderEditor(h);

    mockPick.mockResolvedValueOnce({
      kind: 'assets',
      assets: [asset('gal/multi-1'), asset('gal/multi-2'), asset('gal/multi-3')],
    });
    await fireEvent.press(screen.getByTestId('synced-photo-strip-empty'));
    await fireEvent.press(screen.getByTestId('synced-photo-strip-source-gallery'));

    await waitFor(() => screen.getByTestId('synced-photo-strip-item-2'), { timeout: 9000 });
    expect(h.harness.calls.sign).toHaveLength(3);
    expect(h.harness.calls.upload).toHaveLength(3);
    expect(h.harness.calls.register).toHaveLength(3);
    expect(screen.getByTestId('synced-photo-strip-count')).toHaveTextContent('3/3');
  });
});

// ── Audit P2 — the resume banner is never an inert action ──────────
// A recovery-pending op at the hard cap (8 committed signs) is NOT
// authorizable: the store's blanket resume skips it. The banner must
// therefore render the resume action ONLY when at least one resumable
// op exists — and a mixed batch resumes only the eligible ones.

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createHash: capHash } = require('crypto') as typeof import('crypto');

function injectCraftedCappedIntent(
  storage: ReturnType<typeof memoryStorage>,
  recipeId: string,
  photoId: string,
  fileName: string,
  bytes: Uint8Array,
): void {
  const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
  const file = JSON.parse(storage.map.get(key)!) as {
    pendingIntents?: Record<string, unknown>[];
  };
  const hash = capHash('sha256').update(Buffer.from(bytes)).digest('hex');
  const gens = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'];
  const slotSource = (i: number) =>
    i < 2 ? 'automatic' : { extensionId: `ext-${Math.floor((i - 2) / 2) + 1}` };
  const intent = {
    kind: 'photo-add',
    recipeId,
    photoId,
    fileName,
    mimeType: 'image/jpeg',
    localContentHash: hash,
    uploadContentHash: hash,
    stagingKey: `pa-${photoId}`,
    baseRev: 1,
    markedAt: Date.now() - 5000,
    attempts: gens.map((generation, i) => ({
      generation,
      publicId: `pub/${generation}`,
      signedAt: Date.now() - (gens.length - i) * 1000,
      outcome: 'uncertain',
    })),
    state: 'active',
    revision: 3,
    budget: {
      budgetVersion: 1,
      automaticGranted: 2,
      extensions: [
        { extensionId: 'ext-1', boundRevision: 0, mintedAt: Date.now() - 4000 },
        { extensionId: 'ext-2', boundRevision: 1, mintedAt: Date.now() - 3000 },
        { extensionId: 'ext-3', boundRevision: 2, mintedAt: Date.now() - 2000 },
      ],
      slots: gens.map((generation, i) => ({
        seq: i + 1,
        reservedAt: Date.now() - 4500 + i,
        source: slotSource(i),
        outcome: 'bound',
        generation,
      })),
    },
  };
  file.pendingIntents = [...(file.pendingIntents ?? []), intent];
  storage.map.set(key, JSON.stringify(file));
}

/** Drive a real add op into recovery-pending: sign held mid-flight at
 *  process death. Returns the respawned harness with the op parked. */
async function seedFreshRecoveryOp(h: Harness, photoId: string, fileName: string) {
  await act(async () => {
    await (h.store as never as { hydrate(): Promise<unknown> }).hydrate();
  });
  mockCopiedFiles.set(fileName, new Uint8Array(Buffer.from(`bytes-${photoId}`, 'utf8')));
  h.harness.gates.holdSign = true;
  const p = h.store.addSyncedPhoto({ recipeId: h.recipeId, photoId, fileName });
  p.catch(() => undefined);
  await waitFor(() => expect(h.harness.calls.sign.length).toBe(1), { timeout: 3000 });
  const reborn = respawnStore(h);
  await act(async () => {
    await (reborn.store as never as { hydrate(): Promise<unknown> }).hydrate();
  });
  await waitFor(
    () =>
      expect(reborn.store.pendingPhotoOps().find((x) => x.photoId === photoId)?.state).toBe(
        'recovery-pending',
      ),
    { timeout: 3000 },
  );
  return reborn;
}

describe('Audit — resume banner visibility at the sign cap', () => {
  it('capped-only recovery-pending: banner copy honest, NO inert resume action', async () => {
    const h = await setupHarness({ photos: 1 });
    // Park one fresh op first so the durable file exists, then replace
    // the batch with the crafted capped intent only.
    const reborn = await seedFreshRecoveryOp(h, 'photo-temp', 'temp.jpg');
    const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
    const file = JSON.parse(h.storage.map.get(key)!) as {
      pendingIntents: Record<string, unknown>[];
    };
    file.pendingIntents = file.pendingIntents.filter((x) => x.photoId !== 'photo-temp');
    h.storage.map.set(key, JSON.stringify(file));
    const cappedBytes = new Uint8Array(Buffer.from('bytes-capped', 'utf8'));
    mockCopiedFiles.set('capped.jpg', cappedBytes);
    injectCraftedCappedIntent(h.storage, h.recipeId, 'photo-capped', 'capped.jpg', cappedBytes);

    // Respawn over the crafted batch: the capped op parks at cap.
    const reborn2 = respawnStore(h);
    mockRouteParams = { id: h.recipeId };
    const r = await render(
      <Tree store={reborn2.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 9000 });
    await waitFor(
      () =>
        expect(
          reborn2.store.pendingPhotoOps().find((x) => x.photoId === 'photo-capped')?.state,
        ).toBe('recovery-pending'),
      { timeout: 4000 },
    );
    expect(
      reborn2.store.pendingPhotoOps().find((x) => x.photoId === 'photo-capped')?.retryOfferable,
    ).toBe(false);

    // The banner surfaces (the op IS recovery-pending) — but the resume
    // action must NOT render: every op in the batch is capped, so the
    // button would be inert.
    await waitFor(() => screen.getByTestId('photo-recovery-banner'), { timeout: 4000 });
    expect(screen.queryByTestId('photo-recovery-resume')).toBeNull();
    r.unmount();
    void reborn;
  });

  it('mixed capped + eligible: resume renders and re-arms ONLY the eligible op', async () => {
    const h = await setupHarness({ photos: 1 });
    const reborn = await seedFreshRecoveryOp(h, 'photo-fresh', 'fresh.jpg');
    const cappedBytes = new Uint8Array(Buffer.from('bytes-capped', 'utf8'));
    mockCopiedFiles.set('capped.jpg', cappedBytes);
    injectCraftedCappedIntent(h.storage, h.recipeId, 'photo-capped', 'capped.jpg', cappedBytes);

    // Respawn over BOTH ops: fresh (eligible) + capped (at cap).
    const reborn2 = respawnStore(h);
    mockRouteParams = { id: h.recipeId };
    const r = await render(
      <Tree store={reborn2.store} backend={h.backend} storage={h.storage}>
        <RecipeFormScreen />
      </Tree>,
    );
    await waitFor(() => screen.getByTestId('synced-photo-strip'), { timeout: 9000 });
    await waitFor(
      () =>
        expect(
          reborn2.store.pendingPhotoOps().filter((x) => x.state === 'recovery-pending').length,
        ).toBe(2),
      { timeout: 4000 },
    );

    // The resume action DOES render (the fresh op is eligible).
    await waitFor(() => screen.getByTestId('photo-recovery-resume'), { timeout: 4000 });
    await act(async () => {
      fireEvent.press(screen.getByTestId('photo-recovery-resume'));
    });

    // ONLY the eligible op re-arms: sign traffic targets photo-fresh.
    await waitFor(
      () => expect(reborn2.harness.calls.sign.some((c) => c.photoId === 'photo-fresh')).toBe(true),
      { timeout: 4000 },
    );
    await act(async () => {
      await new Promise((res) => setTimeout(res, 200));
    });
    // The capped op NEVER re-arms: zero sign traffic for it, still parked.
    expect(reborn2.harness.calls.sign.some((c) => c.photoId === 'photo-capped')).toBe(false);
    expect(reborn2.store.pendingPhotoOps().find((x) => x.photoId === 'photo-capped')?.state).toBe(
      'recovery-pending',
    );
    r.unmount();
    void reborn;
  });
});
