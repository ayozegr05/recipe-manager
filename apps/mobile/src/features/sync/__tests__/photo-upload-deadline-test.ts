import { DEFAULT_DEADLINE_MS } from '@/lib/api-client';
import {
  measurePayloadBytes,
  uploadDeadlineMs,
  UPLOAD_DEADLINE_MARGIN_MS,
  UPLOAD_FLOOR_BANDWIDTH_BPS,
  UPLOAD_MAX_DEADLINE_MS,
  UPLOAD_MIN_DEADLINE_MS,
} from '../../recipes/lib/recipe-photo-upload';
import { uploadMigrationPhoto } from '../recipe-photo-transfer';

/**
 * Size-proportional upload deadline (Phase 4E follow-up). Deterministic
 * coverage of the budget math, the clamp limits, cancellation supremacy
 * over the extended deadline, the lost-response timeout classification
 * and the measurement fallback — fake timers only, never real waiting.
 */

// expo-file-system: the File double exposes a controllable size and
// otherwise inert bytes — measurement is the only surface under test.
let mockFileSize: number | null = null;
let mockFileThrows = false;
jest.mock('expo-file-system', () => ({
  File: class {
    constructor() {
      if (mockFileThrows) throw new Error('native handle unavailable');
    }
    get size() {
      return mockFileSize;
    }
    bytes() {
      return Promise.resolve(new Uint8Array(0));
    }
  },
}));

const ALLOWED = ['https://api.cloudinary.com'];
const uploadInput = (overrides?: {
  signal?: AbortSignal;
  deadlineMs?: number;
  transport?: (
    url: string,
    init: {
      method: 'POST';
      body: FormData;
      redirect: 'error';
      signal: AbortSignal;
    },
  ) => Promise<{ status: number }>;
}) => ({
  allowedUploadOrigins: ALLOWED,
  url: 'https://api.cloudinary.com/v1_1/x/image/upload',
  fields: { public_id: 'recipme/o/r/p1/g1', overwrite: 'false', signature: 's' },
  file: { uri: 'file:///tmp/staged.png', name: 'p1.png', mimeType: 'image/png' },
  ...overrides,
});

/** Transport that accepts the bytes and then never answers — the lost response. */
const hangingTransport = () =>
  jest.fn(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise<{ status: number }>((_res, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('aborted'))),
      ),
  );

describe('uploadDeadlineMs — budget math', () => {
  it('unknown/invalid sizes fall back to the legacy fixed deadline', () => {
    expect(uploadDeadlineMs(null)).toBe(DEFAULT_DEADLINE_MS);
    expect(uploadDeadlineMs(undefined)).toBe(DEFAULT_DEADLINE_MS);
    expect(uploadDeadlineMs(0)).toBe(DEFAULT_DEADLINE_MS);
    expect(uploadDeadlineMs(-5)).toBe(DEFAULT_DEADLINE_MS);
    expect(uploadDeadlineMs(NaN)).toBe(DEFAULT_DEADLINE_MS);
  });

  it('small payloads clamp to the 15 s floor — never less than the legacy contract', () => {
    expect(uploadDeadlineMs(1)).toBe(UPLOAD_MIN_DEADLINE_MS);
    expect(uploadDeadlineMs(1024)).toBe(UPLOAD_MIN_DEADLINE_MS);
    expect(uploadDeadlineMs(100 * 1024)).toBe(UPLOAD_MIN_DEADLINE_MS);
  });

  it('floor boundary: exactly 10 s of transfer + 5 s margin == 15 s; one byte more exceeds it', () => {
    // transferMs == 10_000 exactly at 204 800 bytes (20 KB/s × 10 s).
    expect(uploadDeadlineMs(204800)).toBe(15000);
    expect(uploadDeadlineMs(204801)).toBe(15001);
  });

  it('the physically evidenced payload (1 430 810 B noise photo) gets ~75 s — covers the observed 28 s at 51 KB/s', () => {
    const expected =
      Math.ceil((1430810 / UPLOAD_FLOOR_BANDWIDTH_BPS) * 1000) + UPLOAD_DEADLINE_MARGIN_MS;
    expect(uploadDeadlineMs(1430810)).toBe(expected);
    expect(expected).toBe(74864);
    expect(expected).toBeGreaterThan(28000);
  });

  it('huge payloads clamp to the 120 s cap — the deadline stays a real bound', () => {
    expect(uploadDeadlineMs(100 * 1024 * 1024)).toBe(UPLOAD_MAX_DEADLINE_MS);
    expect(UPLOAD_MAX_DEADLINE_MS).toBe(120000);
  });

  it('cap boundary: the last size fully covered at floor bandwidth, and the first capped one', () => {
    // (120 000 - 5 000) ms of transfer at 20 KB/s == 2 355 200 bytes.
    expect(uploadDeadlineMs(2355200)).toBe(120000);
    expect(uploadDeadlineMs(2355201)).toBe(120000);
    // Below the cap the deadline is still proportional, not clamped.
    expect(uploadDeadlineMs(2 * 1024 * 1024)).toBe(107400);
  });
});

describe('measurePayloadBytes', () => {
  beforeEach(() => {
    mockFileSize = null;
    mockFileThrows = false;
  });

  it('reads the exact size of the frozen payload file', () => {
    mockFileSize = 1430810;
    expect(measurePayloadBytes('file:///tmp/staged.png')).toBe(1430810);
  });

  it('degrades to null on missing/invalid sizes and native failures — never breaks the upload', () => {
    expect(measurePayloadBytes('file:///tmp/staged.png')).toBeNull();
    mockFileSize = 0;
    expect(measurePayloadBytes('file:///tmp/staged.png')).toBeNull();
    mockFileThrows = true;
    expect(measurePayloadBytes('file:///tmp/staged.png')).toBeNull();
  });
});

describe('uploadMigrationPhoto — proportional deadline wiring', () => {
  beforeEach(() => {
    mockFileSize = null;
    mockFileThrows = false;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('small file: the lost response times out exactly at the 15 s floor, error carries the deadline', async () => {
    mockFileSize = 50 * 1024;
    const promise = uploadMigrationPhoto(uploadInput({ transport: hangingTransport() }));
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: 15000,
    });
    await jest.advanceTimersByTimeAsync(14999);
    // Not yet — the timer is exact, never early.
    let settled = false;
    promise.catch(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await assertion;
  });

  it('large file: still in flight at 15 s, times out at the proportional deadline', async () => {
    mockFileSize = 1430810; // the physically evidenced noise photo
    const expected = uploadDeadlineMs(1430810);
    const promise = uploadMigrationPhoto(uploadInput({ transport: hangingTransport() }));
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: expected,
    });
    // The legacy fixed deadline passes — the upload is still honestly in flight.
    await jest.advanceTimersByTimeAsync(15000);
    let settled = false;
    promise.catch(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(expected - 15000);
    await assertion;
  });

  it('caller abort mid-upload wins over the extended deadline — AbortError, never ApiTimeoutError', async () => {
    mockFileSize = 10 * 1024 * 1024; // capped 120 s deadline
    const controller = new AbortController();
    const promise = uploadMigrationPhoto(
      uploadInput({ transport: hangingTransport(), signal: controller.signal }),
    );
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(20000);
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    await assertion;
    // And the (much later) deadline never reclassifies the outcome.
    await jest.advanceTimersByTimeAsync(120000);
  });

  it('measurement failure falls back to the legacy fixed deadline — never worse than before', async () => {
    mockFileThrows = true;
    const promise = uploadMigrationPhoto(uploadInput({ transport: hangingTransport() }));
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: 15000,
    });
    await jest.advanceTimersByTimeAsync(15000);
    await assertion;
  });

  it('an explicit deadlineMs override wins verbatim over the proportional computation', async () => {
    mockFileSize = 10 * 1024 * 1024;
    const promise = uploadMigrationPhoto(
      uploadInput({ transport: hangingTransport(), deadlineMs: 40 }),
    );
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: 40,
    });
    await jest.advanceTimersByTimeAsync(40);
    await assertion;
  });

  it('provider rejection inside the extended window keeps the PHOTO_PROVIDER_REJECTED classification', async () => {
    mockFileSize = 10 * 1024 * 1024;
    const rejecting = jest.fn(async () => ({ status: 400 }));
    await expect(uploadMigrationPhoto(uploadInput({ transport: rejecting }))).rejects.toMatchObject(
      { status: 400, code: 'PHOTO_PROVIDER_REJECTED' },
    );
  });
});

/**
 * Transport that completely ignores the AbortSignal — the exact
 * audit-P2 adversary: it never observes init.signal.
 */
const deafHangingTransport = () =>
  jest.fn(
    (_url: string, _init: { signal: AbortSignal }) => new Promise<{ status: number }>(() => {}),
  );

describe('uploadMigrationPhoto — uncooperative transport (audit P2, PR #48)', () => {
  beforeEach(() => {
    mockFileSize = null;
    mockFileThrows = false;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('1. transport ignores abort and never answers: cancel at 200 ms rejects immediately — zero extra clock', async () => {
    mockFileSize = 10 * 1024 * 1024; // capped 120 s deadline
    const controller = new AbortController();
    const promise = uploadMigrationPhoto(
      uploadInput({ transport: deafHangingTransport(), signal: controller.signal }),
    );
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(200);
    controller.abort();
    // Zero additional time may pass: the rejection is event-driven, so it
    // provably does NOT wait for the 120 s deadline nor for the transport.
    await jest.advanceTimersByTimeAsync(0);
    await assertion;
    // And the deadline firing much later never reclassifies the outcome.
    await jest.advanceTimersByTimeAsync(120000);
  });

  it('2. transport answers 200 in the same tick the caller cancels: vetoed, never a success', async () => {
    let resolveTransport!: (v: { status: number }) => void;
    const transport = jest.fn(
      (_url: string, _init: { signal: AbortSignal }) =>
        new Promise<{ status: number }>((res) => {
          resolveTransport = res;
        }),
    );
    const controller = new AbortController();
    const promise = uploadMigrationPhoto(uploadInput({ transport, signal: controller.signal }));
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(200);
    // The exchange settles FIRST (race would fulfil 200) and the abort
    // lands in the same synchronous batch — the late-result veto must
    // refuse to convert the cancelled operation into a success.
    resolveTransport({ status: 200 });
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    await assertion;
  });

  it('3. already-aborted signal: zero transport dispatch', async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = deafHangingTransport();
    await expect(
      uploadMigrationPhoto(uploadInput({ transport, signal: controller.signal })),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(transport).not.toHaveBeenCalled();
  });

  it('4. a cooperative 200 inside the deadline still resolves cleanly', async () => {
    mockFileSize = 1430810;
    const transport = jest.fn(async () => ({ status: 200 }));
    await expect(uploadMigrationPhoto(uploadInput({ transport }))).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
