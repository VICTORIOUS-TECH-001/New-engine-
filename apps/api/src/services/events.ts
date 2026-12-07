import { desc, eq } from 'drizzle-orm';
import { auditLogs, taskCheckpoints, taskEvents } from '../db/schema.js';
import type { Database } from '../db/client.js';
import { createId } from '../utils/id.js';

export async function logEvent(
  db: Database,
  taskId: string | null,
  eventType: string,
  message: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(taskEvents).values({ id: createId('evt'), taskId, eventType, message, metadata });
}

export async function logAudit(
  db: Database,
  actor: string,
  action: string,
  resourceType?: string,
  resourceId?: string,
  details: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(auditLogs).values({
    id: createId('audit'),
    actor,
    action,
    resourceType: resourceType ?? null,
    resourceId: resourceId ?? null,
    details,
  });
}

export async function saveCheckpoint(
  db: Database,
  taskId: string,
  stage: string,
  state: Record<string, unknown>,
  output: string,
): Promise<void> {
  const previous = await db
    .select({ version: taskCheckpoints.version })
    .from(taskCheckpoints)
    .where(eq(taskCheckpoints.taskId, taskId))
    .orderBy(desc(taskCheckpoints.version))
    .limit(1);
  const version = (previous[0]?.version ?? 0) + 1;
  await db.insert(taskCheckpoints).values({
    id: createId('ckpt'),
    taskId,
    version,
    stage,
    state,
    output,
  });
}
