import { z } from 'zod';

export const RECIPE_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export const recipeDifficultySchema = z.enum(RECIPE_DIFFICULTIES);
export type RecipeDifficulty = z.infer<typeof recipeDifficultySchema>;

export const MEASUREMENT_UNITS = [
  'g',
  'kg',
  'ml',
  'l',
  'tsp',
  'tbsp',
  'cup',
  'unit',
  'pinch',
] as const;
export const measurementUnitSchema = z.enum(MEASUREMENT_UNITS);
export type MeasurementUnit = z.infer<typeof measurementUnitSchema>;

export const SOCIAL_PLATFORMS = ['instagram', 'tiktok', 'facebook', 'text'] as const;
export const socialPlatformSchema = z.enum(SOCIAL_PLATFORMS);
export type SocialPlatform = z.infer<typeof socialPlatformSchema>;

/** Stable recipe category ids — never index by translated label. */
export const RECIPE_CATEGORY_IDS = ['mains', 'tapas', 'soups-salads', 'desserts'] as const;
export const recipeCategorySchema = z.enum(RECIPE_CATEGORY_IDS);
export type RecipeCategoryId = z.infer<typeof recipeCategorySchema>;

/** Provenance of a stored recipe — 'migrated' marks opted-in local copies. */
export const RECIPE_SOURCE_TYPES = [
  'manual',
  'migrated',
  'instagram',
  'tiktok',
  'facebook',
  'text',
] as const;
export const recipeSourceTypeSchema = z.enum(RECIPE_SOURCE_TYPES);
export type RecipeSourceType = z.infer<typeof recipeSourceTypeSchema>;

/** Storage backends for recipe photo assets (Phase 4B provider port). */
export const RECIPE_PHOTO_PROVIDERS = ['cloudinary', 'local'] as const;
export const recipePhotoProviderSchema = z.enum(RECIPE_PHOTO_PROVIDERS);
export type RecipePhotoProvider = z.infer<typeof recipePhotoProviderSchema>;
