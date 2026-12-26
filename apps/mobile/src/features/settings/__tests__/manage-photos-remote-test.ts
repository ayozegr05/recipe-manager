import type { ApiClient } from '@/lib/api-client';
import { createRemotePhotoVerifier } from '../manage-photos-remote';

/**
 * The two verification legs (design §7.2 4D.5r2): fresh metadata
 * identity AND a bounded concrete-asset probe. No "metadata says it
 * exists" shortcut — E4D.121/122/126/127.
 */

const RECIPE_ID = 'r'.repeat(24);
const PHOTO = {
  id: 'photo-remote-1',
  url: 'https://cdn.example.com/recipme/o/r/p1/g1',
  publicId: 'recipme/o/r/p1/g1',
  provider: 'cloudinary' as const,
};

function recipeWith(photos: unknown[]) {
  return {
    id: RECIPE_ID,
    clientId: 'mr-x',
    rev: 2,
    title: 'T',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    photos,
    favorite: false,
    tags: [],
    source: { type: 'manual' },
    ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's1', text: 'x' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function apiReturning(payload: unknown): ApiClient {
  return { send: jest.fn(async () => payload) } as unknown as ApiClient;
}

function apiThrowing(): ApiClient {
  return {
    send: jest.fn(async () => {
      throw new Error('network down');
    }),
  } as unknown as ApiClient;
}

const authedRequest = async <T>(run: (bearer: string) => Promise<T>): Promise<T> => run('token');

const INPUT = {
  ownerId: 'user-1',
  recipeId: RECIPE_ID,
  remotePhotoId: 'photo-remote-1',
  publicId: 'recipme/o/r/p1/g1',
};

describe('createRemotePhotoVerifier — identity leg', () => {
  it('metadata carries id+publicId and probe succeeds → true', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([PHOTO]) }),
      authedRequest,
      probe: async () => 'ok',
    });
    await expect(verifier(INPUT)).resolves.toBe(true);
  });

  it('photo absent from the fresh metadata → false, probe never fires (E4D.121)', async () => {
    const probe = jest.fn(async () => 'ok' as const);
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([]) }),
      authedRequest,
      probe,
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('id matches but publicId diverges → false — identity mismatch is never close enough', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([{ ...PHOTO, publicId: 'recipme/other' }]) }),
      authedRequest,
      probe: async () => 'ok',
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
  });

  it('publicId matches but the photo id diverges → false', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([{ ...PHOTO, id: 'another-photo' }]) }),
      authedRequest,
      probe: async () => 'ok',
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
  });

  it('metadata fetch failure (network/401/404) → false (E4D.122)', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiThrowing(),
      authedRequest,
      probe: async () => 'ok',
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
  });
});

describe('createRemotePhotoVerifier — availability leg', () => {
  it('probe reports unavailable (404/absent asset) → false even with valid metadata (E4D.126)', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([PHOTO]) }),
      authedRequest,
      probe: async () => 'unavailable',
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
  });

  it('probe throws (timeout/network) → false, never fatal (E4D.127)', async () => {
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({ recipe: recipeWith([PHOTO]) }),
      authedRequest,
      probe: async () => {
        throw new Error('probe timeout');
      },
    });
    await expect(verifier(INPUT)).resolves.toBe(false);
  });

  it('the probe targets the exact metadata url of the matching photo', async () => {
    const probe = jest.fn(async () => 'ok' as const);
    const verifier = createRemotePhotoVerifier({
      api: apiReturning({
        recipe: recipeWith([{ ...PHOTO, url: 'https://cdn.example.com/exact' }]),
      }),
      authedRequest,
      probe,
    });
    await verifier(INPUT);
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'https://cdn.example.com/exact' }),
    );
  });
});
