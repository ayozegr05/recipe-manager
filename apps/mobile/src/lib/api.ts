import { healthResponseSchema, type HealthResponse } from '@recipe-manager/shared';

/**
 * Base URL of the API, e.g. http://192.168.1.20:3000/api/v1
 * Loaded from apps/mobile/.env (EXPO_PUBLIC_* is inlined at bundle time
 * by Expo — no dotenv plugin required). Only non-secret values allowed.
 */
const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://localhost:3000/api/v1';

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch(`${API_BASE_URL}/health`);
  if (!res.ok) {
    throw new Error(`API responded with status ${res.status}`);
  }
  // Contract check: the response must match the shared schema.
  return healthResponseSchema.parse(await res.json());
}
