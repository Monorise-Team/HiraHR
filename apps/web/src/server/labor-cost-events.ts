import "server-only";
import { kivotasksEmployeeMonthResourceId, type EventEnvelope } from "@monorise-team/events";
import { z } from "zod";
import { getPersonRemovalStatus, lockPersonForWrite, type RawQueryLike } from "./person-removals";

/**
 * Odbiór z KivoTasks tego, czego potrzebują koszty pracy (K-19, ADR-0128): nazw projektów i minut osoby na projektach
 * w miesiącu. Warunek na wersję zasobu jest częścią jednego polecenia SQL, więc spóźnione starsze zdarzenie nigdy nie
 * nadpisze nowszego stanu, także przy dwóch procesach.
 */

/** Zapisane minuty osoby na projektach (`employee_project_months.projects`). */
export const StoredProjectMinutes = z.array(z.object({ projectId: z.string(), minutes: z.number().int().positive() }));

/** Podzbiór klienta transakcji potrzebny do zapisu. */
export interface LaborCostEventTx {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  $queryRaw?: RawQueryLike["$queryRaw"];
}

type ProjectData = { projectId: string; name: string };
type ProjectMonthData = {
  employeeId: string;
  month: string;
  projects: { projectId: string; minutes: number }[];
  otherMinutes: number;
};

/** Zdarzenie z niezgodnym zasobem pomijamy z ostrzeżeniem, żeby nie zatrzymało kanału zdarzeń innych firm. */
function skipMismatched(event: EventEnvelope): void {
  console.warn(`[hirahr.labor-costs] Pominięto ${event.type} z niezgodnym zasobem.`);
}

/** Kontekst firmy bez osoby: tylko taki może zapisywać dane z KivoTasks. */
async function openSystemScope(tx: LaborCostEventTx, organizationId: string): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.organization_id', ${organizationId}, true),
                              set_config('app.account_id', '', true),
                              set_config('app.outbox_worker', '', true)`;
}

/** `kivotasks.project.changed`: z projektu zostaje tylko nazwa do pokazania na ekranie kosztów. */
export async function saveKivotasksProject(
  tx: LaborCostEventTx,
  event: EventEnvelope<string, ProjectData>,
): Promise<void> {
  const { projectId, name } = event.data;
  if (!event.organizationId || event.resourceType !== "project" || event.resourceId !== projectId) {
    return skipMismatched(event);
  }
  await openSystemScope(tx, event.organizationId);
  await tx.$executeRaw`
    INSERT INTO "public"."kivotasks_projects" AS stored (
      "organization_id", "project_id", "name", "resource_version"
    ) VALUES (
      ${event.organizationId}::uuid, ${projectId}::uuid, ${name}, ${event.resourceVersion}::integer
    )
    ON CONFLICT ("organization_id", "project_id") DO UPDATE SET
      "name" = EXCLUDED."name",
      "resource_version" = EXCLUDED."resource_version",
      "updated_at" = CURRENT_TIMESTAMP
    WHERE stored."resource_version" < EXCLUDED."resource_version"`;
}

/**
 * `kivotasks.time_log.project_month_changed`: czas osoby na projektach w miesiącu, w całości zastępuje poprzedni.
 * Osoba, której dane usunięto, nie może dostać spóźnionego miesiąca (K-26, ADR-0120).
 */
export async function saveEmployeeProjectMonth(
  tx: LaborCostEventTx,
  event: EventEnvelope<string, ProjectMonthData>,
): Promise<void> {
  const { employeeId, month, projects, otherMinutes } = event.data;
  if (
    !event.organizationId ||
    event.resourceType !== "employee_month" ||
    event.resourceId !== kivotasksEmployeeMonthResourceId(employeeId, month)
  ) {
    return skipMismatched(event);
  }
  await lockPersonForWrite(tx, event.organizationId, employeeId);
  if ((await getPersonRemovalStatus(tx, event.organizationId, employeeId)) !== "ACTIVE") return;
  await openSystemScope(tx, event.organizationId);
  await tx.$executeRaw`
    INSERT INTO "public"."employee_project_months" AS stored (
      "organization_id", "employee_id", "month", "resource_version", "projects", "other_minutes"
    ) VALUES (
      ${event.organizationId}::uuid, ${employeeId}::uuid, ${month}, ${event.resourceVersion}::integer,
      ${JSON.stringify(projects)}::jsonb, ${otherMinutes}::integer
    )
    ON CONFLICT ("organization_id", "employee_id", "month") DO UPDATE SET
      "resource_version" = EXCLUDED."resource_version",
      "projects" = EXCLUDED."projects",
      "other_minutes" = EXCLUDED."other_minutes",
      "updated_at" = CURRENT_TIMESTAMP
    WHERE stored."resource_version" < EXCLUDED."resource_version"`;
}
