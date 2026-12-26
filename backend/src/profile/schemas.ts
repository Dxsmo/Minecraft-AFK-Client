import { z } from "zod";

const ids = z.array(z.string().min(1).max(160)).max(10000)
  .refine(value => new Set(value).size === value.length, "Duplicate IDs are not allowed");

// The website colour of this user; null is the default look.
const color = z.string().regex(/^#[0-9a-f]{6}$/).nullable();

export const preferencesSchema = z.object({
  color: color.default(null),
  accountOrder: ids.default([]),
  blurredAccountIds: ids.default([]),
  uploaderOrder: ids.default([]),
  collapsedUploaderIds: ids.default([]),
}).strict();

export const preferencesPatchSchema = z.object({
  color: color.optional(),
  accountOrder: ids.optional(),
  uploaderOrder: ids.optional(),
  blur: z.object({ accountId: z.string().min(1).max(160), value: z.boolean() }).strict().optional(),
  collapse: z.object({ uploaderId: z.string().min(1).max(160), value: z.boolean() }).strict().optional(),
}).strict().refine(value => Object.keys(value).length > 0, "No preference changes provided");

export type DashboardPreferences = z.infer<typeof preferencesSchema>;
export type PreferencesPatch = z.infer<typeof preferencesPatchSchema>;
