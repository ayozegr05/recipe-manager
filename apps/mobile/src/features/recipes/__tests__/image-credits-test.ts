/// <reference types="node" />
import { existsSync } from 'node:fs';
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
const LICENSE_OK = /^(CC BY|CC BY-SA|CC0|Public domain)/;

type Credit = {
  id: string;
  title?: string;
  url?: string;
  artist?: string;
  license?: string;
  source?: string;
  licenseUrl?: string;
  modified?: string;
};

function creditProblems(entry: Credit): string[] {
  const problems: string[] = [];
  for (const field of [
    'id',
    'title',
    'url',
    'artist',
    'license',
    'source',
    'licenseUrl',
  ] as const) {
    if (!entry[field]) problems.push(`${entry.id}: missing ${field}`);
  }
  if (entry.artist && /unknown/i.test(entry.artist))
    problems.push(`${entry.id}: artist is unknown`);
  if (entry.license && !LICENSE_OK.test(entry.license))
    problems.push(`${entry.id}: unsupported license "${entry.license}"`);
  for (const field of ['url', 'licenseUrl'] as const) {
    if (entry[field] && !/^https?:\/\//.test(entry[field]!))
      problems.push(`${entry.id}: ${field} is not a URL`);
  }
  return problems;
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
      const credit = byId.get(entry.id);
      if (!credit) problems.push(`${entry.id}: missing CREDITS entry`);
      else problems.push(...creditProblems(credit));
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

  it('rejects orphaned credits and registry entries', () => {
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
    expect(problems).toEqual([]);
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
      const credit = byId.get(recipe.id);
      if (!credit) problems.push(`${recipe.id}: missing CREDITS entry`);
      else problems.push(...creditProblems(credit));
    }
    expect(problems).toEqual([]);
  });

  it('rejects orphaned recipe credits', () => {
    const recipes = new Set(DEMO_RECIPES.map((r) => r.id));
    const problems = credits
      .filter((credit) => !recipes.has(credit.id))
      .map((credit) => `credit ${credit.id}: no matching recipe`);
    expect(problems).toEqual([]);
  });
});
