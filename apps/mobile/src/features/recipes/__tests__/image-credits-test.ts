/// <reference types="node" />
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ingredientCredits from '../../../../assets/demo/ingredients/CREDITS.json';
import recipeCredits from '../../../../assets/demo/recipes/CREDITS.json';
import { DEMO_RECIPES } from '../data/demo-recipes';
import { INGREDIENT_CATALOG, isIngredientId } from '../data/ingredients';
import { INGREDIENT_IMAGES } from '../data/ingredient-assets';

/**
 * Image provenance integrity — every bundled photo must trace back to a
 * complete CREDITS.json entry (author, license, source) and every
 * catalog/registry flag must agree with the assets on disk. This is the
 * contract that keeps demo photography licensed and attributable.
 */
const INGREDIENT_ASSETS = path.resolve(__dirname, '../../../../assets/demo/ingredients');
const RECIPE_ASSETS = path.resolve(__dirname, '../../../../assets/demo/recipes');

/**
 * Conservative license policy — explicit identifiers only. Each entry maps
 * to the base of its canonical creativecommons.org URL; a licenseUrl must
 * sit under that base to be consistent with the declared license.
 */
const SUPPORTED_LICENSES: Record<string, string> = {
  'CC BY 1.0': 'https://creativecommons.org/licenses/by/1.0',
  'CC BY 2.0': 'https://creativecommons.org/licenses/by/2.0',
  'CC BY 2.5': 'https://creativecommons.org/licenses/by/2.5',
  'CC BY 3.0': 'https://creativecommons.org/licenses/by/3.0',
  'CC BY 4.0': 'https://creativecommons.org/licenses/by/4.0',
  'CC BY-SA 1.0': 'https://creativecommons.org/licenses/by-sa/1.0',
  'CC BY-SA 2.0': 'https://creativecommons.org/licenses/by-sa/2.0',
  'CC BY-SA 2.5': 'https://creativecommons.org/licenses/by-sa/2.5',
  'CC BY-SA 3.0': 'https://creativecommons.org/licenses/by-sa/3.0',
  'CC BY-SA 4.0': 'https://creativecommons.org/licenses/by-sa/4.0',
  'CC0 1.0': 'https://creativecommons.org/publicdomain/zero/1.0',
  'Public domain': 'https://creativecommons.org/publicdomain/mark/1.0',
};

const MODIFICATION_TYPES = ['cropped-resized', 'resized', 'unmodified', 'other'] as const;

const URL_OK = /^https:\/\/[^\s/]+\.[^\s/]+/;
const ENCODED_OR_MARKUP = /%[0-9a-fA-F]{2}|%u[0-9a-fA-F]{4}|\[\[|\]\]|\(talk\)/;

type Credit = {
  id: string;
  title?: string;
  url?: string;
  artist?: string;
  license?: string;
  source?: string;
  licenseUrl?: string;
  modified?: string;
  modificationType?: string;
};

function isExpectedLicenseUrl(license: string, licenseUrl: string): boolean {
  const base = SUPPORTED_LICENSES[license];
  if (!base) return false;
  const norm = licenseUrl.replace(/\/+$/, '');
  return norm === base || norm.startsWith(`${base}/`);
}

function creditProblems(entry: Credit): string[] {
  const problems: string[] = [];
  const label = entry.id ?? '(no id)';
  for (const field of [
    'id',
    'title',
    'url',
    'artist',
    'license',
    'source',
    'licenseUrl',
    'modified',
    'modificationType',
  ] as const) {
    if (!entry[field] || !String(entry[field]).trim()) problems.push(`${label}: missing ${field}`);
  }
  if (entry.artist) {
    if (/unknown/i.test(entry.artist)) problems.push(`${label}: artist is unknown`);
    if (ENCODED_OR_MARKUP.test(entry.artist))
      problems.push(`${label}: artist has encoding or markup residue`);
  }
  if (entry.license) {
    if (!(entry.license in SUPPORTED_LICENSES))
      problems.push(`${label}: unsupported license "${entry.license}"`);
    else if (entry.licenseUrl && !isExpectedLicenseUrl(entry.license, entry.licenseUrl))
      problems.push(`${label}: licenseUrl does not match license "${entry.license}"`);
  }
  for (const field of ['url', 'source', 'licenseUrl'] as const) {
    if (entry[field] && !URL_OK.test(entry[field]!))
      problems.push(`${label}: ${field} is not a valid https URL`);
  }
  if (
    entry.modificationType &&
    !(MODIFICATION_TYPES as readonly string[]).includes(entry.modificationType)
  )
    problems.push(`${label}: unknown modificationType "${entry.modificationType}"`);
  return problems;
}

function collectionProblems(credits: Credit[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const credit of credits) {
    if (seen.has(credit.id)) problems.push(`duplicate credit id "${credit.id}"`);
    seen.add(credit.id);
    problems.push(...creditProblems(credit));
  }
  return problems;
}

function bundledJpgs(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.jpg'))
    .map((f) => f.replace(/\.jpg$/i, ''));
}

describe('ingredient image credits', () => {
  const credits = ingredientCredits as Credit[];
  const byId = new Map(credits.map((c) => [c.id, c]));

  it('gives every catalog ingredient with hasImage a bundled asset, registry entry and complete credit', () => {
    const problems: string[] = [];
    for (const entry of INGREDIENT_CATALOG.filter((i) => i.hasImage)) {
      if (!INGREDIENT_IMAGES[entry.id]) problems.push(`${entry.id}: missing registry entry`);
      if (!existsSync(path.join(INGREDIENT_ASSETS, `${entry.id}.jpg`)))
        problems.push(`${entry.id}: missing asset file`);
      if (!byId.has(entry.id)) problems.push(`${entry.id}: missing CREDITS entry`);
    }
    expect(problems).toEqual([]);
  });

  it('keeps hasImage:false ingredients out of the registry, assets and credits', () => {
    const problems: string[] = [];
    for (const entry of INGREDIENT_CATALOG.filter((i) => !i.hasImage)) {
      if (INGREDIENT_IMAGES[entry.id]) problems.push(`${entry.id}: unexpected registry entry`);
      if (existsSync(path.join(INGREDIENT_ASSETS, `${entry.id}.jpg`)))
        problems.push(`${entry.id}: unexpected asset file`);
      if (byId.has(entry.id)) problems.push(`${entry.id}: unexpected CREDITS entry`);
    }
    expect(problems).toEqual([]);
  });

  it('rejects orphaned credits, registry entries and asset files', () => {
    const problems: string[] = [];
    const catalog = new Map(INGREDIENT_CATALOG.map((i) => [i.id, i]));
    for (const credit of credits) {
      if (!isIngredientId(credit.id)) {
        problems.push(`credit ${credit.id}: not in catalog`);
        continue;
      }
      const entry = catalog.get(credit.id);
      if (!entry?.hasImage) problems.push(`credit ${credit.id}: hasImage is false`);
      if (!INGREDIENT_IMAGES[credit.id])
        problems.push(`credit ${credit.id}: missing registry entry`);
    }
    for (const id of Object.keys(INGREDIENT_IMAGES)) {
      if (!isIngredientId(id) || !catalog.get(id)?.hasImage)
        problems.push(`registry ${id}: hasImage is false`);
      if (!byId.has(id)) problems.push(`registry ${id}: missing credit`);
    }
    for (const id of bundledJpgs(INGREDIENT_ASSETS)) {
      if (!byId.has(id)) problems.push(`asset ${id}.jpg: bundled file has no credit`);
    }
    expect(problems).toEqual([]);
  });

  it('has complete, consistent and unique credit entries', () => {
    expect(collectionProblems(credits)).toEqual([]);
  });
});

describe('recipe image credits', () => {
  const credits = recipeCredits as Credit[];
  const byId = new Map(credits.map((c) => [c.id, c]));

  it('gives every demo recipe a bundled asset and complete credit', () => {
    const problems: string[] = [];
    for (const recipe of DEMO_RECIPES) {
      if (!recipe.image) problems.push(`${recipe.id}: missing image`);
      if (!existsSync(path.join(RECIPE_ASSETS, `${recipe.id}.jpg`)))
        problems.push(`${recipe.id}: missing asset file`);
      if (!byId.has(recipe.id)) problems.push(`${recipe.id}: missing CREDITS entry`);
    }
    expect(problems).toEqual([]);
  });

  it('rejects orphaned recipe credits and asset files', () => {
    const recipes = new Set(DEMO_RECIPES.map((r) => r.id));
    const problems: string[] = credits
      .filter((credit) => !recipes.has(credit.id))
      .map((credit) => `credit ${credit.id}: no matching recipe`);
    for (const id of bundledJpgs(RECIPE_ASSETS)) {
      if (!byId.has(id)) problems.push(`asset ${id}.jpg: bundled file has no credit`);
    }
    expect(problems).toEqual([]);
  });

  it('has complete, consistent and unique credit entries', () => {
    expect(collectionProblems(credits)).toEqual([]);
  });
});

describe('credit validation rejects malformed entries', () => {
  const valid: Credit = {
    id: 'x',
    title: 'Some photo',
    url: 'https://example.com/x.jpg',
    artist: 'Jane Doe',
    license: 'CC BY 2.0',
    source: 'https://example.com/x',
    licenseUrl: 'https://creativecommons.org/licenses/by/2.0/',
    modified: 'Resized from the original',
    modificationType: 'resized',
  };

  it('accepts a well-formed entry and a trailing-slash licenseUrl', () => {
    expect(creditProblems(valid)).toEqual([]);
    expect(
      creditProblems({ ...valid, licenseUrl: 'https://creativecommons.org/licenses/by/2.0' }),
    ).toEqual([]);
  });

  it('rejects unsupported licenses (ND, NC, malformed)', () => {
    for (const license of [
      'CC BY-ND 4.0',
      'CC BY-NC 2.0',
      'CC BY-NC-SA 4.0',
      'CC BYSA 2.0',
      'CC BY',
      'GPL',
    ]) {
      expect(creditProblems({ ...valid, license })).toContain(
        `x: unsupported license "${license}"`,
      );
    }
  });

  it('rejects a licenseUrl inconsistent with the declared license', () => {
    expect(
      creditProblems({
        ...valid,
        license: 'CC BY 2.0',
        licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      }),
    ).toContain('x: licenseUrl does not match license "CC BY 2.0"');
  });

  it('rejects missing required fields and missing modification info', () => {
    const { modified: _m, modificationType: _mt, ...noMod } = valid;
    expect(creditProblems(noMod)).toEqual(
      expect.arrayContaining(['x: missing modified', 'x: missing modificationType']),
    );
    const { artist: _a, ...noArtist } = valid;
    expect(creditProblems(noArtist)).toContain('x: missing artist');
  });

  it('rejects invalid or non-https URLs', () => {
    expect(creditProblems({ ...valid, source: 'not-a-url' })).toContain(
      'x: source is not a valid https URL',
    );
    expect(
      creditProblems({ ...valid, licenseUrl: 'http://creativecommons.org/licenses/by/2.0' }),
    ).toContain('x: licenseUrl is not a valid https URL');
  });

  it('rejects unknown or unverifiable authorship', () => {
    expect(creditProblems({ ...valid, artist: 'Unknown' })).toContain('x: artist is unknown');
    expect(creditProblems({ ...valid, artist: 'Krzysztof%20Puszczy%u0144ski' })).toContain(
      'x: artist has encoding or markup residue',
    );
  });

  it('rejects duplicate credit ids', () => {
    expect(collectionProblems([valid, { ...valid }])).toContain('duplicate credit id "x"');
  });
});
