import "server-only";
import { scopeOf, type PermissionSnapshot } from "@monorise-team/permissions";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import type { Caller } from "./auth";
import { canOrganizationWide } from "./permissions";
import { scopeCoversPerson } from "./people-access";

export interface LeaveAccess {
  readonly self: boolean;
  /** Widzi saldo i wnioski osoby. */
  readonly canView: boolean;
  /** Rozpatruje oczekujące wnioski osoby (nigdy własne). */
  readonly canDecide: boolean;
  /** Kadry: saldo, wpisy za osobę, wycofanie dowolnego aktywnego wpisu. */
  readonly canManage: boolean;
  /** Widzi rodzaj „zwolnienie lekarskie” i uwagi do niego. */
  readonly canSeeSick: boolean;
}

export function leaveAccessFor(
  caller: Pick<Caller, "employeeId">,
  snapshot: PermissionSnapshot,
  employeeId: string,
  unitIds: readonly string[],
): LeaveAccess {
  const keys = HIRAHR_PERMISSIONS.keys;
  const self = caller.employeeId === employeeId;
  const approve = scopeCoversPerson(scopeOf(snapshot, keys["leave.approve"]), employeeId, unitIds);
  const manage = scopeCoversPerson(scopeOf(snapshot, keys["leave.manage"]), employeeId, unitIds);
  return {
    self,
    canView: self || approve || manage,
    canDecide: !self && (approve || manage),
    canManage: manage,
    canSeeSick: self || canOrganizationWide(snapshot, keys["leave.manage"]),
  };
}
