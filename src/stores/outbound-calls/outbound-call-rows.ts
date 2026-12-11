import { type EffectKey } from "@agboss/core/stores";
import { OutboundCallStatus, type OutboundCallRecord } from "@agboss/core";
import { z } from "zod";
import { escapedJsonOf, escapedText, unescapedJson } from "../nul-escape.js";

/**
 * The rows of `agboss_outbound_calls` (agbossjs/agboss#505, #508): a call's record as `jsonb`, its
 * strings escaped (agbossjs/agboss#521), and where a key's row is — by its step, or by its tenant,
 * name and business key. A row read back is checked field by field: rows are never trusted.
 */

const text = z.string();
const Failure = z.strictObject({ name: text, code: text, message: text });

const StoredCall = z.strictObject({
  rootExecutionId: text,
  executionId: text,
  workflow: text,
  target: text,
  operation: text,
  idempotencyKey: text,
  request: text,
  attempt: z.number().int(),
  attemptOwner: text,
  step: z.strictObject({ nodeId: text, visitNumber: z.number().int() }),
  tenantId: text,
  name: text,
  status: z.enum(OutboundCallStatus),
  result: text.optional(),
  failure: Failure.optional(),
  token: z.number().int(),
  leaseExecutionId: text,
  businessKey: text.optional(),
  fingerprint: text.optional(),
  businessKeyHash: text.optional(),
  recordedAt: text,
  endedAt: text.optional(),
  // agbossjs/agboss#658: on the store's time; none on a row written before
  attemptStartedAt: text.optional(),
  firstAttemptStartedAt: text.optional(),
});

const CallRow = z.object({ record: z.unknown() });

/** The record of a row (`SELECT record …`). */
export const callRecordOf = (row: unknown): OutboundCallRecord =>
  StoredCall.parse(unescapedJson(CallRow.parse(row).record));

/** A record (or a part of one) as the `jsonb` parameter that keeps it. */
export const storedJsonOf = (record: Partial<OutboundCallRecord>): string => escapedJsonOf(record);

/**
 * Where `key`'s row is, from parameter `$<from>` on: the condition and its parameters — by its
 * step (`business_key IS NULL`), or by its tenant, name and business key (#508).
 */
export function whereOf(
  key: Pick<EffectKey, "businessKey" | "scopeKey" | "idempotencyKey" | "name" | "tenantId">,
  from: number,
): readonly [string, readonly string[]] {
  const [a, b, c] = [from, from + 1, from + 2].map((index) => `$${String(index)}`);
  if (key.businessKey === undefined)
    return [
      `scope_key = ${String(a)} AND idempotency_key = ${String(b)} AND name = ${String(c)} AND business_key IS NULL`,
      [key.scopeKey, escapedText(key.idempotencyKey), key.name],
    ];
  return [
    `tenant_id = ${String(a)} AND name = ${String(b)} AND business_key = ${String(c)}`,
    [key.tenantId, key.name, escapedText(key.businessKey)],
  ];
}

/** The change of a compare-and-set: the columns set and the record's fields over the old ones. */
export interface Change {
  readonly status: OutboundCallStatus;
  readonly attempt?: number;
  readonly attemptOwner?: string;
  readonly expiresAt?: Date | null;
  readonly fields: Partial<OutboundCallRecord>;
}

/** The state the row must still be in: its status and attempt owner, its attempt when given. */
export interface AsRead {
  readonly status: OutboundCallStatus;
  readonly attempt?: number;
  readonly attemptOwner: string;
}

/** What a compare-and-set changes, given the store's time the fence decided by. */
export type ChangeAt = (now: Date) => Change;

export const SAVE = `INSERT INTO agboss_outbound_calls (scope_key, idempotency_key, name, tenant_id,
    root_execution_id, business_key, status, attempt, attempt_owner, expires_at, record,
    owner_id, thread_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, $10::jsonb, $11, $12)
  ON CONFLICT DO NOTHING`;

/** A record's last ending gone (`result`, `failure`, `endedAt`), the change's fields over it. */
export const CHANGED_RECORD = "(record - 'result' - 'failure' - 'endedAt') || $1::jsonb";

/** The parameters of `SAVE`: the key, the root, the record's status and attempt, the record and the keys an erasure selects by. */
export const saveValuesOf = (
  key: EffectKey,
  record: OutboundCallRecord,
  rootExecutionId: string,
): readonly unknown[] => [
  ...[key.scopeKey, escapedText(key.idempotencyKey), key.name, key.tenantId, rootExecutionId],
  key.businessKey === undefined ? null : escapedText(key.businessKey),
  ...[record.status, record.attempt, escapedText(record.attemptOwner), storedJsonOf(record)],
  // a key the call has not is bound as the driver binds `undefined`: NULL
  ...[key.ownerId, key.threadId],
];
