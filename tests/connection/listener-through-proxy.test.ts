/**
 * The core hands a store the connection behind a guard proxy (the effect guard, agbossjs/agboss#1459): `listenerOf`
 * finds the connection's settings and listeners through it, never "made outside its constructor" (the child queue's
 * watch failed to open under the proxy, 2026-12-08).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostgresConnection } from "../../src/index.js";
import { PostgresListener } from "../../src/connection/listener.js";
import { listenerOf } from "../../src/connection/postgres-connection.js";

const URL = "postgres://app:secret@db:5432/app";

/** The proxy the guard makes: a function's call is made on the target, a property is read from it. */
const guarded = (connection: PostgresConnection): PostgresConnection =>
  new Proxy(connection, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (...args: unknown[]): unknown =>
            (value as (...a: unknown[]) => unknown).apply(target, args)
        : value;
    },
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listenerOf under a proxy of the connection", () => {
  it("opens the listener with the connection's own settings", async () => {
    const open = vi
      .spyOn(PostgresListener, "open")
      .mockRejectedValue(new Error("opened with the settings"));
    const connection = new PostgresConnection({ url: URL });

    await expect(
      listenerOf(guarded(connection), { channel: "c", onNotify: () => undefined } as never),
    ).rejects.toThrow("opened with the settings");

    expect(open).toHaveBeenCalledWith(expect.objectContaining({ url: URL }));
    await connection.onDestroy();
  });

  it("a destroyed connection refuses a listener through the proxy too", async () => {
    const connection = new PostgresConnection({ url: URL });
    await connection.onDestroy();

    await expect(
      listenerOf(guarded(connection), { channel: "c", onNotify: () => undefined } as never),
    ).rejects.toThrow(/closed/u);
  });
});
