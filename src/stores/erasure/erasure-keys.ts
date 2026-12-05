import { ErasureKind, type ErasureScope } from "@agboss/core";

/** The owner and thread columns a scope names: `null` where it has none. */
export const keysOf = (
  scope: ErasureScope,
): { readonly owner: string | null; readonly thread: string | null } => ({
  owner: scope.kind === ErasureKind.Owner ? scope.ownerId : null,
  thread: scope.kind === ErasureKind.Thread ? scope.threadId : null,
});
