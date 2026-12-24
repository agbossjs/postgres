import { ExecutionRecordStatus, type QueuedRootExecution } from "@agboss/core";
import type { RootClaimCodecs } from "@agboss/core/stores";
import type { RootClaimEligibility } from "@agboss/core";
import { z } from "zod";

/** The rows of `agboss_root_execution_queue` and the statements of its claim (agbossjs/agboss#1614, ADR-0045). */

/** The channel a save that queues a root notifies, with the schema as its payload (as the child queue's, agbossjs/agboss#777). */
export const ROOT_QUEUED_CHANNEL = "agboss_root_queued";

const RootRow = z.object({
  tenant_id: z.string(),
  execution_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
  workflow: z.string(),
  start_name: z.string(),
  status: z.enum(ExecutionRecordStatus),
  payload: z.string().nullable(),
  tenant_weight: z.number(),
  queued_at: z.date(),
  instance_id: z.string().nullable(),
  claimed_at: z.date().nullable(),
  ended_at: z.date().nullable(),
  build_id: z.string().nullable(),
  snapshot_hash: z.string().nullable(),
  build_sequence: z.number().nullable(),
  idempotency_key_digest: z.string().nullable(),
  fingerprint: z.string().nullable(),
  idempotency_expires_at: z.date().nullable(),
  schedule_slot_key: z.string().nullable(),
  target_build_id: z.string().nullable(),
  target_profile: z.string().nullable(),
  experiment_id: z.string().nullable(),
  variant_id: z.string().nullable(),
  is_shadow_dry_run: z.boolean().nullable(),
  erased: z.boolean(),
  payload_codec: z.string().nullable(),
});

/** A column's `NULL` as an absent field. */
const unnull = <T>(value: T | null): T | undefined => value ?? undefined;

/** The business key's expiry: absent without a key, `null` for a key that never expires. */
const expiryOf = (row: z.infer<typeof RootRow>): Date | null | undefined =>
  row.idempotency_key_digest === null ? undefined : row.idempotency_expires_at;

/** A row as the contract gives it back. */
export function rootOf(row: unknown): QueuedRootExecution {
  const parsed = RootRow.parse(row);
  return {
    tenantId: parsed.tenant_id,
    executionId: parsed.execution_id,
    threadId: parsed.thread_id,
    ownerId: unnull(parsed.owner_id),
    workflow: parsed.workflow,
    start: parsed.start_name,
    status: parsed.status,
    payload: parsed.payload,
    payloadCodec: unnull(parsed.payload_codec),
    tenantWeight: parsed.tenant_weight,
    queuedAt: parsed.queued_at,
    instanceId: unnull(parsed.instance_id),
    claimedAt: unnull(parsed.claimed_at),
    endedAt: unnull(parsed.ended_at),
    buildId: unnull(parsed.build_id),
    snapshotHash: unnull(parsed.snapshot_hash),
    buildSequence: unnull(parsed.build_sequence),
    idempotencyKeyDigest: unnull(parsed.idempotency_key_digest),
    fingerprint: unnull(parsed.fingerprint),
    idempotencyExpiresAt: expiryOf(parsed),
    scheduleSlotKey: unnull(parsed.schedule_slot_key),
    targetBuildId: unnull(parsed.target_build_id),
    targetProfile: unnull(parsed.target_profile),
    experimentId: unnull(parsed.experiment_id),
    variantId: unnull(parsed.variant_id),
    isShadowDryRun: unnull(parsed.is_shadow_dry_run),
    erased: parsed.erased ? true : undefined,
  };
}

/** The columns an insert writes, in the order of `INSERT`: an absent field is a `NULL`. */
export function valuesOf(root: QueuedRootExecution): readonly unknown[] {
  return [
    ...[root.tenantId, root.executionId, root.threadId, root.ownerId, root.workflow],
    ...[root.start, root.payload, root.tenantWeight, root.queuedAt, root.buildId],
    ...[root.snapshotHash, root.buildSequence, root.idempotencyKeyDigest, root.fingerprint],
    ...[root.idempotencyExpiresAt, root.scheduleSlotKey, root.targetBuildId, root.targetProfile],
    ...[root.experimentId, root.variantId, root.isShadowDryRun, root.payloadCodec],
  ].map((value) => value ?? null);
}

/**
 * The insert of a `Queued` row (its columns `valuesOf`'s, the status a constant), and the answer of a row already queued under
 * this id: nothing — the caller reads it. A root queued wakes the workers, delivered at commit, in the same statement.
 */
export const INSERT = `WITH saved AS (INSERT INTO agboss_root_execution_queue (tenant_id, execution_id, thread_id, owner_id,
    workflow, start_name, status, payload, tenant_weight, queued_at, build_id, snapshot_hash, build_sequence,
    idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile,
    experiment_id, variant_id, is_shadow_dry_run, payload_codec)
  VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
  ON CONFLICT (tenant_id, execution_id) DO NOTHING RETURNING *),
  woken AS (SELECT pg_notify('${ROOT_QUEUED_CHANNEL}', current_schema()) FROM saved)
  SELECT saved.* FROM saved LEFT JOIN woken ON true`;

/**
 * What a claim by a build may take (agbossjs/agboss#1465 R11, #1665): a row pinned to a build (`target_build_id`) is its
 * build's alone — an unset eligibility takes unpinned rows only —, a row with no `snapshot_hash` is as before, else its rank
 * is at most the claimer's and its `(snapshot_hash, "workflow:start_name")` is among the pairs given as two arrays. One
 * clause of the claim's own statement, so the choice and the mark are one atomic step. `first` is the placeholder of the
 * build's id, the next three of the rank and the two arrays.
 */
export function eligibleOf(
  eligibility: RootClaimEligibility | undefined,
  first: number,
): { readonly sql: string; readonly parameters: readonly unknown[] } {
  if (eligibility === undefined) return { sql: "AND q.target_build_id IS NULL", parameters: [] };
  const slot = (at: number): string => `$${String(first + at)}`;
  const [self, rank, hashes, entries] = [slot(0), slot(1), slot(2), slot(3)];
  return {
    sql: `AND (q.target_build_id IS NULL OR q.target_build_id = ${self}::text)
      AND (q.snapshot_hash IS NULL OR (q.build_sequence IS NOT NULL AND q.build_sequence <= ${rank}::integer
        AND (q.snapshot_hash, q.workflow || ':' || q.start_name)
          IN (SELECT * FROM unnest(${hashes}::text[], ${entries}::text[]))))`,
    parameters: [
      eligibility.selfBuildId ?? null,
      eligibility.buildSequence,
      eligibility.entries.map((entry) => entry.snapshotHash),
      eligibility.entries.map((entry) => entry.entryKey),
    ],
  };
}

/** The condition of a row (`alias`) whose payload codec the claimer cannot read and that was queued within the wait (#1689). `first`: the placeholder of the instant, the next the known ids. */
const unreadOnly = (alias: string, first: number): string =>
  `(${alias}.payload_codec IS NOT NULL AND ${alias}.queued_at >= $${String(first)}::timestamptz
    AND NOT (${alias}.payload_codec = ANY($${String(first + 1)}::text[])))`;

/**
 * The condition and its parameters of the rows a claim with `codecs` passes over (#1689): an unread `Queued` row (`q`), and
 * every later `Queued` row of its thread (after it by `queued_at`, then `execution_id`), which waits behind it.
 */
export function skippedOf(
  codecs: RootClaimCodecs,
  first: number,
): { readonly sql: string; readonly parameters: readonly unknown[] } {
  return {
    sql: `(${unreadOnly("q", first)} OR EXISTS (SELECT 1 FROM agboss_root_execution_queue head
      WHERE head.tenant_id = q.tenant_id AND head.thread_id = q.thread_id AND head.status = 'queued'
        AND NOT head.erased AND ${unreadOnly("head", first)}
        AND (head.queued_at < q.queued_at
          OR (head.queued_at = q.queued_at AND head.execution_id < q.execution_id))))`,
    parameters: [codecs.giveUpBefore, [...codecs.known]],
  };
}

/** The unread rows alone (#1689), oldest first: what `codecBlocked` names. */
export const unreadOf = (
  codecs: RootClaimCodecs,
  first: number,
): { readonly sql: string; readonly parameters: readonly unknown[] } => ({
  sql: unreadOnly("q", first),
  parameters: [codecs.giveUpBefore, [...codecs.known]],
});

/**
 * Claims the longest-waiting `Queued` root in one statement: the row is locked with `FOR UPDATE SKIP LOCKED` (a row another
 * instance is claiming is passed over, never waited for) and marked running for this instance — `MATERIALIZED`, run once
 * (agbossjs/agboss#720: a plan made for an empty queue must not rescan it per row). `$1` the instance, `$2` the instant.
 */
export const claimOf = (extra: string): string => `WITH first AS MATERIALIZED (
    SELECT q.tenant_id, q.execution_id FROM agboss_root_execution_queue q
    WHERE q.status = 'queued' AND NOT q.erased ${extra}
    ORDER BY q.queued_at, q.execution_id COLLATE "C" LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE agboss_root_execution_queue AS queued
  SET status = 'running', instance_id = $1, claimed_at = $2
  FROM first
  WHERE queued.tenant_id = first.tenant_id AND queued.execution_id = first.execution_id
  RETURNING queued.*`;
