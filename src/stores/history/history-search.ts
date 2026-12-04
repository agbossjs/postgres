import type { ExecutionHistorySearch } from "@agboss/core/stores";
import { historyLimitOf, historyPositionOf } from "@agboss/core/stores";

/**
 * The `WHERE` of a history search (agbossjs/agboss#1030) over the columns and indexes of
 * `agboss_execution_history`, and the keyset past a cursor — `(started_ms, tenant_id, execution_id)`
 * as a row comparison over byte-ordered (`COLLATE "C"`) columns, the order of the core's contract.
 * Only the filters a search names are in the statement, so each reads its own index.
 */
export interface SearchStatement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
  /** The page size asked (the statement reads one more to know whether a next page exists). */
  readonly limit: number;
}

/** The statement of a search. A cursor no page gave, or a bad limit, is a `RangeError`. */
export function searchStatementOf(search: ExecutionHistorySearch): SearchStatement {
  const limit = historyLimitOf(search);
  const values: unknown[] = [];
  const clauses: string[] = [];
  const add = (clause: (placeholder: string) => string, value: unknown): void => {
    values.push(value);
    clauses.push(clause(`$${String(values.length)}`));
  };
  add((at) => `started_ms >= ${at}::bigint`, search.from.getTime());
  add((at) => `started_ms < ${at}::bigint`, search.to.getTime());
  if (search.tenantId !== undefined) add((at) => `tenant_id = ${at}::text`, search.tenantId);
  if (search.workflow !== undefined) add((at) => `workflow = ${at}::text`, search.workflow);
  if (search.routeSignature !== undefined)
    add((at) => `route = ${at}::text`, search.routeSignature);
  if (search.status !== undefined) add((at) => `status = ANY(${at}::text[])`, [...search.status]);
  if (search.hasFeedback !== undefined)
    clauses.push(search.hasFeedback ? "feedback_count > 0" : "feedback_count = 0");
  if (search.hasAnomaly !== undefined)
    clauses.push(search.hasAnomaly ? "anomaly_count > 0" : "anomaly_count = 0");
  if (search.cursor !== undefined) {
    const after = historyPositionOf(search.cursor);
    values.push(after.startedMilliseconds, after.tenantId, after.executionId);
    const [at, tenant, execution] = [values.length - 2, values.length - 1, values.length];
    clauses.push(
      `(started_ms, tenant_id, execution_id) > ($${String(at)}::bigint, $${String(tenant)}::text COLLATE "C", $${String(execution)}::text COLLATE "C")`,
    );
  }
  values.push(limit + 1);
  return {
    sql: `SELECT record FROM agboss_execution_history WHERE ${clauses.join(" AND ")}
      ORDER BY started_ms, tenant_id, execution_id LIMIT $${String(values.length)}`,
    parameters: values,
    limit,
  };
}
