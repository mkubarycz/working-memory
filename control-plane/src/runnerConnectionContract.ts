import { z } from 'zod';

export const runnerConnectionIssueSchema = z.object({
  jobId: z.string().uuid(), leaseToken: z.string().min(32).max(128), connectionId: z.string().uuid(),
  test: z.boolean().default(false), sourceId: z.string().min(1).max(512).optional(),
}).strict();
export const runnerConnectionCapabilitySchema = z.object({
  type: z.literal('working-memory'), id: z.string().uuid(), url: z.literal('/runner-connections/v1'),
  jobId: z.string().uuid(), credential: z.string().min(32),
  inboxId: z.string().uuid().optional(), topicTypeId: z.string().uuid().optional(), expiresAt: z.number(),
}).strict();
export type RunnerConnectionCapability = z.infer<typeof runnerConnectionCapabilitySchema>;
export const runnerConnectionOperationSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('create'), kind: z.string(), sourceId: z.string().min(1).max(512),
    spec: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ operation: z.literal('read'), id: z.string().uuid() }).strict(),
  z.object({ operation: z.literal('update'), id: z.string().uuid(), expectedResourceVersion: z.number().int(),
    spec: z.record(z.string(), z.unknown()) }).strict(),
]);
export const runnerConnectionRequestSchema = z.object({
  jobId: z.string().uuid(),
  // Deprecated: accepted for immutable published runner images, never used for authorization or ordering.
  sequence: z.number().int().nonnegative().optional(),
  request: runnerConnectionOperationSchema,
}).strict();
