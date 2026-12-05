import { ErasureKind, type ErasureScope } from "@agboss/core";

/**
 * The text a request's selector is known by: what two requests for the same data share (one unfinished job each).
 * An owner and a thread are in separate namespaces of one tenant. (The core's own `selectorKeyOf` is not on the store
 * SPI; the text is this store's alone, never compared with another store's.)
 */
export function selectorKeyOf(scope: ErasureScope): string {
  return JSON.stringify([
    scope.tenantId,
    scope.kind,
    scope.kind === ErasureKind.Owner ? scope.ownerId : "",
    scope.kind === ErasureKind.Thread ? scope.threadId : "",
  ]);
}

/** The owner and thread columns a scope names: `null` where it has none. */
export const keysOf = (
  scope: ErasureScope,
): { readonly owner: string | null; readonly thread: string | null } => ({
  owner: scope.kind === ErasureKind.Owner ? scope.ownerId : null,
  thread: scope.kind === ErasureKind.Thread ? scope.threadId : null,
});
