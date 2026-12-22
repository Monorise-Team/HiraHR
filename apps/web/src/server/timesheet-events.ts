import "server-only";
import {
  timotimeTimesheetResourceId,
  type EventEnvelope,
  type TimotimeTimesheetDay,
  type TimotimeTimesheetTotals,
} from "@monorise-team/events";
import { getPersonRemovalStatus, lockPersonForWrite, type RawQueryLike } from "./person-removals";

/**
 * Odbiór zatwierdzonych miesięcy czasu pracy z TimoTime (K-11, ADR-0122).
 *
 * Wersja zasobu leży w tym samym wierszu co miesiąc, a warunek `resource_version <` jest częścią jednego polecenia
 * SQL, więc spóźnione starsze zdarzenie (obu typów) nigdy nie nadpisze nowszego stanu, także przy dwóch procesach.
 */

const TIMESHEET_RESOURCE_TYPE = "timesheet";

/** Podzbiór klienta transakcji potrzebny do zapisu miesiąca. */
export interface TimesheetEventTx {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $queryRaw?: RawQueryLike["$queryRaw"];
}

type ApprovedData = {
  employeeId: string;
  month: string;
  revision: number;
  days: TimotimeTimesheetDay[];
  totals: TimotimeTimesheetTotals;
};
type ReopenedData = { employeeId: string; month: string; revision: number };

/**
 * Sprawdza zgodność koperty z danymi i ustawia w transakcji kontekst firmy bez osoby (tylko taki może zapisać miesiąc).
 * Zdarzenie z niezgodnym zasobem pomijamy z ostrzeżeniem, żeby nie zatrzymało kanału zdarzeń innych firm.
 */
async function openTimesheetScope(
  tx: TimesheetEventTx,
  event: EventEnvelope<string, ReopenedData>,
): Promise<string | null> {
  const { employeeId, month } = event.data;
  if (
    !event.organizationId ||
    event.resourceType !== TIMESHEET_RESOURCE_TYPE ||
    event.resourceId !== timotimeTimesheetResourceId(employeeId, month)
  ) {
    console.warn(`[hirahr.timesheets] Pominięto ${event.type} z niezgodnym zasobem.`);
    return null;
  }
  // Osoba całkowicie usunięta nie może dostać spóźnionego miesiąca czasu pracy (K-26, ADR-0120).
  await lockPersonForWrite(tx, event.organizationId, employeeId);
  if ((await getPersonRemovalStatus(tx, event.organizationId, employeeId)) === "PURGED") {
    return null;
  }
  await tx.$executeRaw`SELECT set_config('app.organization_id', ${event.organizationId}, true),
                              set_config('app.account_id', '', true),
                              set_config('app.outbox_worker', '', true)`;
  return event.organizationId;
}

/** `timotime.timesheet.approved`: miesiąc zatwierdzony; w całości zastępuje poprzednie zatwierdzenie. */
export async function saveApprovedTimesheet(
  tx: TimesheetEventTx,
  event: EventEnvelope<string, ApprovedData>,
): Promise<void> {
  const organizationId = await openTimesheetScope(tx, event);
  if (!organizationId) return;
  const { employeeId, month, revision, days, totals } = event.data;
  await tx.$executeRaw`
    INSERT INTO "public"."employee_timesheets" AS stored (
      "organization_id", "employee_id", "month", "state", "resource_version", "revision",
      "days", "totals", "approved_at", "reopened_at"
    ) VALUES (
      ${organizationId}::uuid, ${employeeId}::uuid, ${month}, 'APPROVED', ${event.resourceVersion}::integer,
      ${revision}::integer, ${JSON.stringify(days)}::jsonb, ${JSON.stringify(totals)}::jsonb,
      ${event.occurredAt}::timestamptz, NULL
    )
    ON CONFLICT ("organization_id", "employee_id", "month") DO UPDATE SET
      "state" = EXCLUDED."state",
      "resource_version" = EXCLUDED."resource_version",
      "revision" = EXCLUDED."revision",
      "days" = EXCLUDED."days",
      "totals" = EXCLUDED."totals",
      "approved_at" = EXCLUDED."approved_at",
      "reopened_at" = NULL,
      "updated_at" = CURRENT_TIMESTAMP
    WHERE stored."resource_version" < EXCLUDED."resource_version"`;
}

/**
 * `timotime.timesheet.reopened`: miesiąc czeka na ponowne zatwierdzenie. Liczby z tego samego zatwierdzenia zostają
 * do wglądu, a z innego (gdy zatwierdzenie do nas nie dotarło) znikają, żeby nie pokazać niewłaściwych.
 */
export async function saveReopenedTimesheet(
  tx: TimesheetEventTx,
  event: EventEnvelope<string, ReopenedData>,
): Promise<void> {
  const organizationId = await openTimesheetScope(tx, event);
  if (!organizationId) return;
  const { employeeId, month, revision } = event.data;
  await tx.$executeRaw`
    INSERT INTO "public"."employee_timesheets" AS stored (
      "organization_id", "employee_id", "month", "state", "resource_version", "revision", "reopened_at"
    ) VALUES (
      ${organizationId}::uuid, ${employeeId}::uuid, ${month}, 'REOPENED', ${event.resourceVersion}::integer,
      ${revision}::integer, ${event.occurredAt}::timestamptz
    )
    ON CONFLICT ("organization_id", "employee_id", "month") DO UPDATE SET
      "state" = EXCLUDED."state",
      "resource_version" = EXCLUDED."resource_version",
      "revision" = EXCLUDED."revision",
      "days" = CASE WHEN stored."revision" = EXCLUDED."revision" THEN stored."days" END,
      "totals" = CASE WHEN stored."revision" = EXCLUDED."revision" THEN stored."totals" END,
      "approved_at" = CASE WHEN stored."revision" = EXCLUDED."revision" THEN stored."approved_at" END,
      "reopened_at" = EXCLUDED."reopened_at",
      "updated_at" = CURRENT_TIMESTAMP
    WHERE stored."resource_version" < EXCLUDED."resource_version"`;
}
