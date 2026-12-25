import { insertedContext as wrap } from "paseo-plugin-core/context";

/** Where an inserted text comes from; it names the part of paseo-continuity that wrote it. */
export type InsertedContextSource = "pressure" | "compact" | "handoff";

/**
 * Wraps text that paseo-continuity inserts into an agent's context, so the agent
 * can tell it apart from user and harness text at a glance. Every inserted
 * message and line goes through this; an agent-written body stays intact inside.
 */
export function insertedContext(source: InsertedContextSource, body: string): string {
  return wrap(`paseo-continuity/${source}`, body);
}
