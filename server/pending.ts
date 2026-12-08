import type { JsonValue } from "@getpaseo/protocol/agent-types";

/** The metadata key under which the plugin records an agent's pending action. */
const PENDING_KEY = "paseo-continuity";

/** A compaction whose queued messages wait for the originating turn to end. */
interface PendingCompaction {
  readonly kind: "compact";
  readonly messageIds: readonly string[];
}

export type PendingAction = PendingCompaction;

export function readPending(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): PendingAction | undefined {
  const value = metadata?.[PENDING_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { kind, messageIds } = value;
  if (kind !== "compact" || !Array.isArray(messageIds)) return undefined;
  const ids = messageIds.filter((id): id is string => typeof id === "string");
  return { kind, messageIds: ids };
}

export function pendingMetadata(action: PendingAction | null): Record<string, JsonValue> {
  if (action === null) return { [PENDING_KEY]: null };
  return { [PENDING_KEY]: { kind: action.kind, messageIds: [...action.messageIds] } };
}
