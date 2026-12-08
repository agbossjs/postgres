import { erasingOn } from "./erasure/erase-by-map.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_TREE_DATA_MAP } from "./data-maps/record-maps.js";
import {
  ExecutionTreeRepository,
  Injectable,
  type ExecutionTree,
  type ExecutionTreeValue,
} from "@agboss/core";
import { z } from "zod";
import { PostgresConnection } from "../connection/postgres-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import { inPoolTransaction } from "../connection/transaction.js";
import { checkTreeNotErased } from "./cancel-fence.js";
import { escapedJsonOf, unescapedJson } from "./nul-escape.js";

/** A stored value as JSON gives it back: what `saveIfAbsentInTree` wrote. */
const TreeValue: z.ZodType<ExecutionTreeValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(TreeValue),
    z.record(z.string(), TreeValue),
  ]),
);

const ValueRow = z.object({ value: z.unknown() });

/**
 * `ExecutionTreeRepository` on PostgreSQL (#265, #482): one row per key of a tree, its value as
 * `jsonb`. `saveIfAbsentInTree` is one `INSERT … ON CONFLICT DO NOTHING RETURNING`, so of two
 * instances saving one key exactly one gets `true` (the other's insert waits for the first's
 * row, then does nothing). Listed in `@Application({ providers })` with `postgresUrl`.
 */
@Injectable({ deps: [PostgresConnection], effect: "writes-db" })
export class PostgresExecutionTreeRepository extends ExecutionTreeRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_TREE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_TREE_DATA_MAP);

  constructor(private readonly connection: PostgresConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean> {
    // an erased tree refuses the write, read in the write's own transaction (agbossjs/agboss#1471, decision 25)
    const saved = await inPoolTransaction(this.connection.pool, async (client) => {
      await checkTreeNotErased(client, tree, "saveInTree");
      return changesOf(
        client,
        `INSERT INTO agboss_execution_tree_keys (tenant_id, root_execution_id, tree_key, value)
         VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING RETURNING 1`,
        [tree.tenantId, tree.rootExecutionId, key, escapedJsonOf(value)],
      );
    });
    return saved === 1;
  }

  async findByIdInTree(tree: ExecutionTree, key: string): Promise<ExecutionTreeValue | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT value FROM agboss_execution_tree_keys
       WHERE tenant_id = $1 AND root_execution_id = $2 AND tree_key = $3`,
      [tree.tenantId, tree.rootExecutionId, key],
    );
    return row === undefined
      ? undefined
      : TreeValue.parse(unescapedJson(ValueRow.parse(row).value));
  }

  async deleteAllInTree(tree: ExecutionTree): Promise<void> {
    await changesOf(
      this.connection.pool,
      "DELETE FROM agboss_execution_tree_keys WHERE tenant_id = $1 AND root_execution_id = $2",
      [tree.tenantId, tree.rootExecutionId],
    );
  }
}
