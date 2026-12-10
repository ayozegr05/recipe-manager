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
