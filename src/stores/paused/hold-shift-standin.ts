import { PauseStatus, type HoldShift, type PauseRecord } from "@agboss/core";
import type { PauseTransition } from "@agboss/core/stores";

/**
 * TODO(core export): `holdShiftChange` of `@agboss/core/stores` (agbossjs/agboss#1458). The core
 * keeps the rule in `infrastructure/pause-hold-shift.ts` but does not yet export it to a store;
 * this stand-in has its name and signature and restates nothing else, so the swap is one import.
 * Delete this file when the export lands.
 */
export function holdShiftChange(pause: PauseRecord, shift: HoldShift): PauseTransition | undefined {
  if (pause.status !== PauseStatus.Pending) return undefined;
  if ((pause.shiftedHoldEpoch ?? 0) >= shift.holdEpoch) return undefined;
  const marked = { ...pause, shiftedHoldEpoch: shift.holdEpoch };
  const expired = pause.expiresAt !== undefined && pause.expiresAt <= shift.heldAt;
  if (expired) return { pause: marked, notices: [] };
  const moved = (at: Date | undefined): Date | undefined =>
    at === undefined ? undefined : new Date(at.getTime() + shift.delta);
  const shifted = moved(pause.expiresAt);
  const expiresAt =
    shifted !== undefined && pause.boundAt !== undefined && pause.boundAt < shifted
      ? pause.boundAt
      : shifted;
  const remind = moved(pause.remindAt);
  const isOvertaken = remind !== undefined && expiresAt !== undefined && remind >= expiresAt;
  const maxExpiresAt = moved(pause.maxExpiresAt);
  return {
    pause: {
      ...marked,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      remindAt: isOvertaken ? undefined : remind,
      ...(maxExpiresAt === undefined ? {} : { maxExpiresAt }),
    },
    notices: [],
  };
}
