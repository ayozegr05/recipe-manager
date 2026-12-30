// E4F.46 — detail-view photo source merge: local thumbs until
// registration, confirmed photos win, never a hole nor a duplicate.
import { detailPhotoSources } from '../lib/detail-photo-sources';
import type { PendingPhotoOp } from '../lib/remote-recipe-store';
import type { SyncedRecipe } from '../data/local-recipe';

jest.mock('expo-file-system', () => ({
  File: class {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = parts.map(String).join('/');
    }
  },
  Directory: class {},
  Paths: { document: 'doc' },
}));

function syncedRecipe(photos: { id: string; url: string }[]): SyncedRecipe {
  return {
    id: 'srv-1',
    clientId: 'local-x',
    rev: 3,
    title: 't',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    ingredients: [],
    steps: [],
    tags: [],
    favorite: false,
    photos: photos.map((p) => ({
      id: p.id,
      url: p.url,
      publicId: `pub-${p.id}`,
      width: 1,
      height: 1,
      format: 'jpg',
    })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as SyncedRecipe;
}

function op(photoId: string, markedAt: number, over: Partial<PendingPhotoOp> = {}): PendingPhotoOp {
  return {
    kind: 'photo-add',
    recipeId: 'srv-1',
    photoId,
    state: 'active',
    cancelled: false,
    attempts: 0,
    markedAt,
    fileName: `file-${photoId}.jpg`,
    ...over,
  };
}

describe('E4F.46 — detailPhotoSources', () => {
  it('echo with zero photos + pending ops → local thumbs in markedAt order', () => {
    const recipe = syncedRecipe([]);
    const sources = detailPhotoSources(recipe, [op('p2', 200), op('p1', 100)]);
    expect(sources).toHaveLength(2);
    expect((sources[0] as { uri: string }).uri).toContain('file-p1.jpg');
    expect((sources[1] as { uri: string }).uri).toContain('file-p2.jpg');
  });

  it('confirmed photos win over the pending thumb of the same photoId — never a duplicate', () => {
    const recipe = syncedRecipe([{ id: 'p1', url: 'https://remote/p1' }]);
    const sources = detailPhotoSources(recipe, [op('p1', 100), op('p2', 200)]);
    expect(sources).toHaveLength(2);
    expect((sources[0] as { uri: string }).uri).toBe('https://remote/p1');
    expect((sources[1] as { uri: string }).uri).toContain('file-p2.jpg');
  });

  it('cancelled ops contribute nothing — the user withdrew them', () => {
    const recipe = syncedRecipe([]);
    const sources = detailPhotoSources(recipe, [op('p1', 100, { cancelled: true })]);
    expect(sources).toHaveLength(0);
  });

  it('ops of other recipes never leak in; photo-del ops contribute nothing', () => {
    const recipe = syncedRecipe([]);
    const sources = detailPhotoSources(recipe, [
      op('p1', 100, { recipeId: 'srv-other' }),
      op('p2', 200, { kind: 'photo-del' }),
    ]);
    expect(sources).toHaveLength(0);
  });

  it('after full registration the sources are exactly the remote photos — no residue', () => {
    const recipe = syncedRecipe([
      { id: 'p1', url: 'https://remote/p1' },
      { id: 'p2', url: 'https://remote/p2' },
    ]);
    const sources = detailPhotoSources(recipe, []);
    expect(sources).toHaveLength(2);
    expect((sources[0] as { uri: string }).uri).toBe('https://remote/p1');
  });
});
