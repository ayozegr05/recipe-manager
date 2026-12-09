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
