import { z } from "zod";

/**
 * The workspace list of config.yaml just before #1733 was merged (1d53b7d3^1), written out: it must not follow today's schema.
 * That version refuses the whole list when a workspace has `review_rules`.
 */
export const OldWorkspaceListSchema = z.array(
  z
    .object({
      id: z.string(),
      name: z.string(),
      members: z.array(z.string()).default([]),
      limits: z.object({}).prefault({}),
      hosts: z.array(z.string()).default([]),
      connectors: z.array(z.string()).default([]),
    })
    .strict(),
);

export const olderVersionReads = (list: unknown): boolean => OldWorkspaceListSchema.safeParse(list).success;
