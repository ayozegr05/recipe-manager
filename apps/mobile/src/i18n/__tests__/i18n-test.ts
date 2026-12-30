import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18n } from 'i18n-js';
import { en, type Messages } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import { loadLanguagePreference, nest, resolveLocale } from '@/i18n';

/**
 * Catalog guarantees required by the i18n contract: EN/ES key parity
 * (also enforced at type level), English fallback, %{interpolation}
 * and one/other pluralization.
 */

type Catalog = Record<string, unknown>;

function flatten(catalog: Catalog, prefix = ''): Record<string, unknown> {
  return Object.entries(catalog).reduce<Record<string, unknown>>((acc, [k, v]) => {
    const path = `${prefix}${k}`;
    if (typeof v === 'object' && v !== null) {
      Object.assign(acc, flatten(v as Catalog, `${path}.`));
    } else {
      acc[path] = v;
    }
    return acc;
  }, {});
}

/** i18n-js resolves dotted keys as scopes — `nest` (imported) builds that shape. */

describe('translation catalogs', () => {
  it('en and es have identical key sets', () => {
    const enKeys = Object.keys(flatten(en as Catalog)).sort();
    const esKeys = Object.keys(flatten(es as Catalog)).sort();
    expect(esKeys).toEqual(enKeys);
  });

  it('nesting loses no keys — no leaf/prefix collisions', () => {
    // Regression: a leaf like 'common.language' used as a scope prefix
    // ('common.language.auto') silently dropped keys in sloppy mode and
    // crashed Hermes in strict mode.
    for (const catalog of [en, es]) {
      expect(Object.keys(flatten(nest(catalog))).sort()).toEqual(
        Object.keys(flatten(catalog)).sort(),
      );
    }
  });

  it('every message is a non-empty string', () => {
    for (const catalog of [en, es] as Catalog[]) {
      for (const value of Object.values(flatten(catalog))) {
        expect(typeof value).toBe('string');
        expect((value as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe('i18n behavior', () => {
  const i18n = new I18n({ en: nest(en), es: nest(es) });
  i18n.defaultLocale = 'en';
  i18n.enableFallback = true;

  it('translates the same key differently per locale', () => {
    i18n.locale = 'es';
    expect(i18n.t('common.retry')).toBe('Reintentar');
    i18n.locale = 'en';
    expect(i18n.t('common.retry')).toBe('Retry');
  });

  it('falls back to English for a key missing in the active locale', () => {
    const partial = new I18n({
      en: { only: { here: 'English only' } },
      es: {} as Messages,
    });
    partial.defaultLocale = 'en';
    partial.enableFallback = true;
    partial.locale = 'es';
    expect(partial.t('only.here')).toBe('English only');
  });

  it('interpolates %{placeholders}', () => {
    i18n.locale = 'en';
    expect(i18n.t('dev.showcase.demo.interpolation', { name: 'Ayoze' })).toBe('Hello, Ayoze');
    i18n.locale = 'es';
    expect(i18n.t('dev.showcase.demo.interpolation', { name: 'Ayoze' })).toBe('Hola, Ayoze');
  });

  it('pluralizes with the count option', () => {
    i18n.locale = 'en';
    expect(i18n.t('items.count', { count: 1 })).toBe('1 item');
    expect(i18n.t('items.count', { count: 5 })).toBe('5 items');
    i18n.locale = 'es';
    expect(i18n.t('items.count', { count: 1 })).toBe('1 elemento');
    expect(i18n.t('items.count', { count: 5 })).toBe('5 elementos');
  });
});

describe('resolveLocale', () => {
  it.each([
    ['en-US', 'en'],
    ['es-MX', 'es'],
    ['es', 'es'],
    ['fr-FR', 'en'], // unsupported → fallback
    [null, 'en'],
    [undefined, 'en'],
  ])('maps %s → %s', (input, expected) => {
    expect(resolveLocale(input)).toBe(expected);
  });
});

describe('loadLanguagePreference', () => {
  it('falls back to auto when the storage read stays pending', async () => {
    // A hung getItem must not freeze the startup gate — the bounded wait
    // resolves to 'auto' instead of loading forever.
    const spy = jest
      .spyOn(AsyncStorage, 'getItem')
      .mockImplementationOnce(() => new Promise(() => {}));
    await expect(loadLanguagePreference(10)).resolves.toBe('auto');
    spy.mockRestore();
  });
});

describe('migration abort copy truthfulness (4D.7 fix 3-C)', () => {
  // A cancelled run is TERMINAL by design — no resume exists for it.
  // The copy must never promise one, in any catalog.
  const flattenOne = (catalog: Record<string, unknown>, prefix = ''): Record<string, unknown> =>
    Object.entries(catalog).reduce<Record<string, unknown>>((acc, [k, v]) => {
      const path = `${prefix}${k}`;
      if (typeof v === 'object' && v !== null) {
        Object.assign(acc, flattenOne(v as Record<string, unknown>, `${path}.`));
      } else {
        acc[path] = v;
      }
      return acc;
    }, {});

  it('abortedBody never promises resumption and states the terminal truth — EN+ES', () => {
    for (const [catalog, noWords, yesWords] of [
      [
        en,
        ['you can resume', 'can resume to', 'resume to finish'],
        ['cannot be resumed', 'stay in your account', 'remain on this device'],
      ],
      [
        es,
        ['reanudar para', 'puedes reanudar'],
        ['no se puede reanudar', 'permanecen en tu cuenta', 'siguen en este dispositivo'],
      ],
    ] as const) {
      const body = String(
        flattenOne(catalog as Record<string, unknown>)['migration.progress.abortedBody'] ?? '',
      ).toLowerCase();
      expect(body.length).toBeGreaterThan(0);
      for (const bad of noWords) {
        // EN forbids the bare promise word entirely; ES forbids the
        // promise phrasing while allowing the terminal negation.
        expect(body.includes(bad.toLowerCase())).toBe(false);
      }
      for (const good of yesWords) {
        expect(body).toContain(good.toLowerCase());
      }
    }
  });

  it('managePhotos copy never promises permanent remote availability — EN+ES', () => {
    const keys = [
      'settings.managePhotos.result.done',
      'settings.managePhotos.confirm.body',
      'settings.managePhotos.intro',
    ];
    for (const catalog of [en, es]) {
      // The catalogs are flat dotted-key records — plural leaves are
      // {one, other} objects at the exact key.
      const flat = catalog as unknown as Record<string, { one?: string; other?: string } | string>;
      for (const key of keys) {
        const leaf = flat[key];
        const text = (
          typeof leaf === 'string' ? leaf : `${leaf?.one ?? ''} ${leaf?.other ?? ''}`
        ).toLowerCase();
        expect(text.length).toBeGreaterThan(0);
        // No permanence claims — the verification is freshness, never
        // a lock on the server (design §7.2 honest limitation).
        expect(text).not.toMatch(
          /stays? in your account|siguen? en tu cuenta|permanentemente|permanently|siempre disponible|always available/,
        );
      }
      // The result copy states what IS true: local copy deleted, remote
      // verified just before.
      const flat2 = flat['settings.managePhotos.result.done'];
      const result = (
        typeof flat2 === 'string' ? flat2 : `${flat2?.one ?? ''} ${flat2?.other ?? ''}`
      ).toLowerCase();
      if (catalog === en) {
        expect(result).toContain('local cop');
        expect(result).toContain('verified as available just before deletion');
      } else {
        expect(result).toContain('copia local');
        expect(result).toContain('justo antes del borrado');
      }
    }
  });

  it('managePhotos result.partial stays neutral for EVERY kept reason — EN+ES', () => {
    // Files are kept for many reasons — referenced, protected, in-use,
    // hash mismatch, remote unverified, delete-failed. The partial
    // result copy must not single out verification as the cause.
    for (const catalog of [en, es]) {
      const flat = catalog as unknown as Record<string, string>;
      const text = String(flat['settings.managePhotos.result.partial'] ?? '').toLowerCase();
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(
        /no longer verif|ya no se pudieron verificar|cannot verify|no se puede verificar/,
      );
      if (catalog === en) {
        expect(text).toContain('kept for safety');
      } else {
        expect(text).toContain('conservadas por seguridad');
      }
    }
  });

  it('recipeEditor.photoLimitHint states exactly the limit of 3 — never claims photos are processing', () => {
    // P3 final-copy correction: the previous copy asserted that photos
    // were still being processed even when all three were confirmed.
    expect(en['recipeEditor.photoLimitHint' as keyof typeof en]).toBe(
      'You have reached the limit of 3 photos.',
    );
    expect(es['recipeEditor.photoLimitHint' as keyof typeof es]).toBe(
      'Has alcanzado el límite de 3 fotos.',
    );
    for (const catalog of [en, es]) {
      const text = String(
        (catalog as unknown as Record<string, string>)['recipeEditor.photoLimitHint'] ?? '',
      ).toLowerCase();
      expect(text).not.toMatch(/process|procesando|being uploaded|subiendo/);
      expect(text).toContain('3');
    }
  });

  it('abortedBody does not promise that a new run is always available', () => {
    for (const catalog of [en, es]) {
      const body = String(
        flattenOne(catalog as Record<string, unknown>)['migration.progress.abortedBody'] ?? '',
      );
      // Unresolved create intents can block a new batch — the copy must
      // stay silent about future runs rather than promise one.
      expect(body).not.toMatch(/whenever|siempre que|cuando quieras|any ?time/i);
    }
  });
});
