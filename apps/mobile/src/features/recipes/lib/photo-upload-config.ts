/**
 * Upload-provider origin allowlist per environment (design §6, file
 * index). The sign response carries a server-chosen upload URL; the
 * transport refuses anything outside this list, so a compromised or
 * misconfigured response can never redirect recipe bytes to an
 * arbitrary host.
 *
 *  - `https://api.cloudinary.com` — the production provider
 *    (PHOTO_PROVIDER unset / 'cloudinary'). The exact cloud name is a
 *    path segment, so the single origin covers every deployment.
 *  - The API's own origin — the dev-only `PHOTO_PROVIDER=local`
 *    receiver is served by the API itself, so development uploads
 *    target the same base URL as every other request (incl. LAN
 *    origins developers point EXPO_PUBLIC_API_BASE_URL at).
 */
export function allowedUploadOrigins(
  apiBaseUrl: string | undefined = process.env.EXPO_PUBLIC_API_BASE_URL,
): readonly string[] {
  const origins = new Set<string>(['https://api.cloudinary.com']);
  if (apiBaseUrl) {
    try {
      origins.add(new URL(apiBaseUrl).origin);
    } catch {
      // A malformed base URL fails closed at the API client already —
      // no additional origin is granted here.
    }
  }
  return [...origins];
}
