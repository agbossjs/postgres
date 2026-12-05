import type { DataMap } from "@agboss/core";
import { EXECUTION_AUDIT_LOG_DATA_MAP } from "./data-maps/record-maps.js";
import { inLongTransaction } from "../connection/transaction.js";
import {
  ExecutionAuditLogRepository,
  Injectable,
  type EndedTree,
  type ExecutionAuditEventRecord,
} from "@agboss/core";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, rowsOf } from "../connection/query.js";
import { auditEventOf } from "./audit-log/audit-event-rows.js";
import { z } from "zod";
import { escapedJsonOf } from "./nul-escape.js";

/**
 * `ExecutionAuditLogRepository` on PostgreSQL (#501, #482): the append-only audit log, one row
 * per takeover, hand-over, fenced effect call or outbound call move (agbossjs/agboss#505) — its
 * record as `jsonb` beside the columns it is found by. `save` is one `INSERT` (rows are never changed); a tree's rows are read oldest first by
 * `occurred_at`, rows of one moment by their identity `id`, which is the order they were committed
 * in whichever instance saved them. The sweep's `deleteByOccurredAtBefore` is one `DELETE` on the
 * `Clock`'s cutoff, passed as a parameter. Every statement runs alone at `READ COMMITTED`. Listed
 * in `@Application({ providers })` with `postgresUrl`; `app.auditLogOf` reads it.
 */
const TreeRow = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

@Injectable({ deps: [PostgresConnection], effect: "writes-db" })
export class PostgresExecutionAuditLogRepository extends ExecutionAuditLogRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_AUDIT_LOG_DATA_MAP;

  constructor(private readonly connection: PostgresConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async save(record: ExecutionAuditEventRecord): Promise<void> {
    await changesOf(
      this.connection.pool,
      `INSERT INTO agboss_execution_lease_events (tenant_id, root_execution_id, occurred_at, record)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [record.tenantId, record.rootExecutionId, new Date(record.occurredAt), escapedJsonOf(record)],
    );
  }

  async findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly ExecutionAuditEventRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      `SELECT record FROM agboss_execution_lease_events
       WHERE tenant_id = $1 AND root_execution_id = $2 ORDER BY occurred_at, id`,
      [tenantId, rootExecutionId],
    );
    return rows.map(auditEventOf);
  }

  /**
   * Removes the audit rows older than `cutoff` — of an ended tree only (#1321b: the log of a live
   * tree is never swept), asked once per tree before its rows go. How many went.
   */
  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const trees = await rowsOf(
      this.connection.pool,
      `SELECT DISTINCT tenant_id, root_execution_id FROM agboss_execution_lease_events
       WHERE occurred_at < $1`,
      [cutoff],
    );
    let removed = 0;
    for (const row of trees) {
      const { tenant_id: tenantId, root_execution_id: rootExecutionId } = TreeRow.parse(row);
      // an ended tree stays ended: asked before its rows go
      if (!(await isEnded({ tenantId, rootExecutionId }))) continue;
      removed += await inLongTransaction(this.connection.pool, (client) =>
        changesOf(
          client,
          `DELETE FROM agboss_execution_lease_events
           WHERE tenant_id = $1 AND root_execution_id = $2 AND occurred_at < $3`,
          [tenantId, rootExecutionId, cutoff],
        ),
      );
    }
    return removed;
  }
}
