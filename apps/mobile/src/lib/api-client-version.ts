/**
 * Client-train announcement (Phase 5.1b, design §3.3a layer 2).
 *
 * The value is the FEATURE TRAIN the client implements — not the
 * marketing version in app.json: `recipme/1.1.0` asserts "this install
 * implements the Phase 5.1 read train" (widened category reader,
 * unknown-id fallback, dynamic catalog). The server's writer gate
 * (`requireClientVersion`) requires exactly this train for category
 * mutations and custom-category-assigning recipe writes; announcing it
 * on every request is truthful because the capability is a property of
 * the binary, not of the call.
 *
 * Protocol semantics: the header exists so the SERVER can narrow the
 * window in which customs are created while stale devices are active —
 * it is never a security boundary and never negotiates content.
 */
export const RECIPME_CLIENT_VERSION = 'recipme/1.1.0';

export const CLIENT_VERSION_HEADER = 'X-RecipMe-Client';
