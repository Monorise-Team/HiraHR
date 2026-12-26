import "server-only";
import { scopeOf } from "@monorise-team/permissions";
import { HIRAHR_PERMISSIONS, WorkforceReportQuery, type WorkforceReport } from "@hirahr/contracts";
import { withUser } from "@hirahr/db";
import { ApiFailure } from "./api";
import type { Caller } from "./auth";
import { requireCompanyDaysOff } from "./company-calendar";
import { getOrganizationDirectory } from "./core-directory";
import { getDb } from "./db";
import { leaveAccessFor } from "./leave-access";
import { scopeCoversPerson } from "./people-access";
import { fromIsoDate, queryRecord, toIsoDate, todayInPoland } from "./people-service";
import { assertProductAccess, canOrganizationWide, getPermissionSnapshot } from "./permissions";
import { loadPersonRemovalDates } from "./person-removals";
import {
  calculateWorkforceReport,
  leaveRequestNeedsSplitting,
  reportAsOfDate,
  type WorkforceReportContract,
  type WorkforceReportLeaveRequest,
  type WorkforceReportPerson,
} from "./workforce-report-calc";

/**
 * Raport kadrowy za rok (`GET /api/v1/reports/workforce`). Tylko odczyt w jednej transakcji `withUser`
 * i wyłącznie liczby zbiorcze: nigdy nie zwraca imion, nazwisk ani identyfikatorów pracowników.
 *
 * Kto co widzi:
 * - wymaga dostępu do produktu oraz `hirahr.employees.read` (własna kartoteka nie rozszerza zasięgu),
 * - `absenceDays` tylko przy `hirahr.leave.approve` albo `hirahr.leave.manage` (dla osób z `canView`),
 * - `absenceDaysByType` tylko przy `hirahr.leave.manage` w zakresie całej firmy, bo rodzaje obejmują
 *   zwolnienie lekarskie.
 */
export async function getWorkforceReport(
  caller: Caller,
  searchParams: URLSearchParams,
  options: { now?: Date } = {},
): Promise<WorkforceReport> {
  const snapshot = await getPermissionSnapshot(caller);
  assertProductAccess(snapshot);

  const keys = HIRAHR_PERMISSIONS.keys;
  const readScope = scopeOf(snapshot, keys["employees.read"]);
  if (readScope.type === "NONE") {
    throw new ApiFailure(403, "PERMISSION_DENIED", "Brak uprawnienia do przeglądania raportów kadrowych");
  }

  const query = WorkforceReportQuery.parse(queryRecord(searchParams));
  const today = todayInPoland(options.now);
  const currentYear = Number(today.slice(0, 4));
  if (query.year > currentYear) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "year", message: `Raport nie może dotyczyć przyszłego roku (maksymalnie ${currentYear})` },
    ]);
  }

  const yearStart = `${query.year}-01-01`;
  const asOf = reportAsOfDate(query.year, today);
  const canSeeAbsences =
    scopeOf(snapshot, keys["leave.approve"]).type !== "NONE" || scopeOf(snapshot, keys["leave.manage"]).type !== "NONE";
  const includeByType = canOrganizationWide(snapshot, keys["leave.manage"]);

  const { organizationId } = caller;
  const [directory, dbData] = await Promise.all([
    getOrganizationDirectory(organizationId),
    withUser(getDb(), caller, async (tx) => {
      const [removedOn, contracts, leaves] = await Promise.all([
        loadPersonRemovalDates(tx, organizationId),
        tx.employmentContract.findMany({
          where: { organizationId },
          select: { id: true, employeeId: true, type: true, startDate: true, endDate: true },
        }),
        canSeeAbsences
          ? tx.leaveRequest.findMany({
              where: {
                organizationId,
                status: "APPROVED",
                startDate: { lte: fromIsoDate(asOf) },
                endDate: { gte: fromIsoDate(yearStart) },
              },
              select: { employeeId: true, type: true, startDate: true, endDate: true, workingDays: true },
            })
          : Promise.resolve([]),
      ]);
      return { removedOn, contracts, leaves };
    }),
  ]);

  const contractsByEmployee = new Map<string, WorkforceReportContract[]>();
  for (const row of dbData.contracts) {
    const list = contractsByEmployee.get(row.employeeId) ?? [];
    list.push({
      id: row.id,
      type: row.type,
      startDate: toIsoDate(row.startDate)!,
      endDate: toIsoDate(row.endDate),
    });
    contractsByEmployee.set(row.employeeId, list);
  }

  const candidateIds = new Set<string>([
    ...directory.people.keys(),
    ...contractsByEmployee.keys(),
    ...dbData.leaves.map((leave) => leave.employeeId),
  ]);

  const people: WorkforceReportPerson[] = [];
  const scopedIds = new Set<string>();
  for (const employeeId of candidateIds) {
    const unitIds = directory.unitsByEmployee.get(employeeId) ?? [];
    if (!scopeCoversPerson(readScope, employeeId, unitIds)) continue;
    if (query.unitId && !unitIds.includes(query.unitId)) continue;
    scopedIds.add(employeeId);
    const removed = dbData.removedOn.get(employeeId) ?? null;
    people.push({
      employeeId,
      active: directory.people.get(employeeId)?.status === "ACTIVE" && removed === null,
      removedOn: removed,
      unitIds,
      contracts: contractsByEmployee.get(employeeId) ?? [],
    });
  }

  // Przy ograniczonym zakresie jednostek albo filtrze jednostki zwracamy tylko jednostki z tego zakresu
  let allowedUnitIds: ReadonlySet<string> | null;
  if (readScope.type === "ORGANIZATION") {
    allowedUnitIds = query.unitId ? new Set([query.unitId]) : null;
  } else if (readScope.unitIds.length > 0) {
    allowedUnitIds = query.unitId
      ? readScope.unitIds.includes(query.unitId)
        ? new Set([query.unitId])
        : new Set<string>()
      : new Set(readScope.unitIds);
  } else {
    allowedUnitIds = query.unitId ? new Set([query.unitId]) : null;
  }

  let absences = null;
  if (canSeeAbsences) {
    const requests: WorkforceReportLeaveRequest[] = [];
    for (const leave of dbData.leaves) {
      if (!scopedIds.has(leave.employeeId)) continue;
      const unitIds = directory.unitsByEmployee.get(leave.employeeId) ?? [];
      // Celowo pusty identyfikator: własne wnioski nie mogą poszerzyć raportu poza uprawnienia
      if (!leaveAccessFor({ employeeId: "" }, snapshot, leave.employeeId, unitIds).canView) continue;
      requests.push({
        employeeId: leave.employeeId,
        type: leave.type,
        startDate: toIsoDate(leave.startDate)!,
        endDate: toIsoDate(leave.endDate)!,
        workingDays: leave.workingDays,
        schedule: directory.scheduleByEmployee.get(leave.employeeId) ?? null,
      });
    }
    const needsDaysOff = requests.some((request) => leaveRequestNeedsSplitting(request, yearStart, asOf));
    const daysOff = needsDaysOff ? await requireCompanyDaysOff(organizationId, yearStart, asOf) : new Set<string>();
    absences = { includeByType, requests, daysOff };
  }

  return calculateWorkforceReport({
    year: query.year,
    today,
    unitId: query.unitId ?? null,
    allowedUnitIds,
    people,
    absences,
  });
}
