import { z } from 'zod';

/**
 * Photo upload contracts (Phase 4B, design §5). Every request carries
 * only client-authored intent — `url`, `width`, `height`, `bytes`,
 * `provider`, `generation` and `rev` are SERVER-managed and rejected
 * by `.strict()`. The `publicId` a client may echo back on register
 * is the exact generation-scoped path the server issued at sign time;
 * eligibility is re-proven inside the atomic commit.
 */

/** Client-issued photo id — url/path-safe, unique per recipe (atomic). */
export const photoIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'Malformed photoId');

/**
 * Generation-scoped storage identity — owned by the server:
 * `recipme/<ownerId>/<recipeId>/<photoId>/<generation>`. The register
 * payload echoes exactly what sign returned; the recipe-scoped prefix
 * is re-validated against the route ids before any provider lookup.
 */
export const photoPublicIdSchema = z
  .string()
  .regex(/^recipme\/[0-9a-f]{24}\/[0-9a-f]{24}\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9-]{1,64}$/i, {
    message: 'Malformed publicId',
  });

/** POST /recipes/:id/photos/sign — allocate an upload generation. */
export const signPhotoRequestSchema = z.object({ photoId: photoIdSchema }).strict();
export type SignPhotoRequest = z.infer<typeof signPhotoRequestSchema>;

/** POST /recipes/:id/photos — bind a verified provider asset. Fenced. */
export const registerPhotoRequestSchema = z
  .object({
    photoId: photoIdSchema,
    publicId: photoPublicIdSchema,
    baseRev: z.number().int().min(1),
  })
  .strict();
export type RegisterPhotoRequest = z.infer<typeof registerPhotoRequestSchema>;

/** DELETE /recipes/:id/photos/:photoId — fenced removal. */
export const deletePhotoRequestSchema = z.object({ baseRev: z.number().int().min(1) }).strict();
export type DeletePhotoRequest = z.infer<typeof deletePhotoRequestSchema>;

/**
 * Sign response — what the client POSTs to the provider host. `fields`
 * carries the signed params (signature, timestamp, public_id,
 * overwrite=false); `publicId` is the generation-scoped path the client
 * must echo on register. No secrets ever appear here.
 */
export const signedUploadSchema = z.object({
  url: z.string().url(),
  fields: z.record(z.string(), z.string()),
  publicId: photoPublicIdSchema,
});
export type SignedUpload = z.infer<typeof signedUploadSchema>;

export const signPhotoResponseSchema = z.object({
  upload: signedUploadSchema,
});
export type SignPhotoResponse = z.infer<typeof signPhotoResponseSchema>;
