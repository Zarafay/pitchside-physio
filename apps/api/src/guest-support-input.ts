import { z } from "zod";
// Leaf schemas: API and standalone workers must not depend on module evaluation order.
export const guestSecretInput = z.string().regex(/^[a-f0-9]{64}$/);
export const guestSessionInput = z
  .object({ reference: z.uuid(), session_secret: guestSecretInput })
  .strict();
export const guestReadInput = guestSessionInput
  .extend({
    after: z.string().max(8192).optional(),
    before: z.string().max(8192).optional(),
  })
  .strict();
