import {
  CONTRACT_TYPES,
  LEAVE_TYPES,
  type ContractType,
  type LeaveType,
  type WorkforceReport,
  type WorkforceReportAbsenceByType,
  type WorkforceReportContractTypeCount,
  type WorkforceReportMonth,
  type WorkforceReportUnitCount,
} from "@hirahr/contracts";
import { countWorkingDays, type WeeklySchedule } from "@/lib/polish-calendar";
import { effectiveContractEndDate, groupContractsIntoEmployments } from "./employment-events-helpers";

/**
 * Czyste obliczenia raportu kadrowego za rok (bez I/O i bez `server-only`, łatwe do testowania bez bazy).
 * Łączenie umów w ciągłe zatrudnienia i ograniczanie daty końca dla osób z usuniętymi danymi
 * korzysta ze wspólnych pomocników z `employment-events-helpers.ts`.
 */

export interface WorkforceReportContract {
  readonly id: string;
  readonly type: ContractType;
  readonly startDate: string;
  readonly endDate: string | null;
}

export interface WorkforceReportPerson {
  readonly employeeId: string;
  readonly active: boolean;
  readonly removedOn: string | null;
  readonly unitIds: readonly string[];
  readonly contracts: readonly WorkforceReportContract[];
}

export interface WorkforceReportLeaveRequest {
  readonly employeeId: string;
  readonly type: LeaveType;
  readonly startDate: string;
  readonly endDate: string;
  readonly workingDays: number;
  readonly schedule: WeeklySchedule | null;
}

export interface WorkforceReportAbsencesInput {
  /** `true` tylko przy `hirahr.leave.manage` w zakresie całej firmy (rodzaje obejmują zwolnienie lekarskie). */
  readonly includeByType: boolean;
  readonly requests: readonly WorkforceReportLeaveRequest[];
  readonly daysOff: ReadonlySet<string>;
}

export interface WorkforceReportInput {
  readonly year: number;
  /** Dzisiejszy dzień w Polsce (`RRRR-MM-DD`). */
  readonly today: string;
  readonly unitId: string | null;
  /** Dozwolone jednostki w zestawieniu `byUnit`; `null` oznacza brak zawężenia. */
  readonly allowedUnitIds: ReadonlySet<string> | null;
  readonly people: readonly WorkforceReportPerson[];
  /** `null`, gdy pytająca osoba nie ma ani `leave.approve`, ani `leave.manage`. */
  readonly absences: WorkforceReportAbsencesInput | null;
}

interface MonthBucket {
  readonly month: string;
  readonly monthStart: string;
  readonly cutoff: string;
  headcount: number;
  started: number;
  ended: number;
  absenceDays: number;
  absenceByType: Map<LeaveType, number>;
}

/** Data graniczna raportu: 31 grudnia roku albo dzisiejszy dzień w Polsce dla bieżącego roku. */
export function reportAsOfDate(year: number, today: string): string {
  const currentYear = Number(today.slice(0, 4));
  return year === currentYear ? today : `${year}-12-31`;
}

/** Czy wniosek przekracza granicę miesiąca, początek roku albo datę `asOf` i wymaga przeliczenia dni roboczych. */
export function leaveRequestNeedsSplitting(
  request: Pick<WorkforceReportLeaveRequest, "startDate" | "endDate">,
  yearStart: string,
  asOf: string,
): boolean {
  return (
    request.startDate < yearStart ||
    request.endDate > asOf ||
    request.startDate.slice(0, 7) !== request.endDate.slice(0, 7)
  );
}

function monthBuckets(year: number, asOf: string): MonthBucket[] {
  const lastMonth = Number(asOf.slice(5, 7));
  const buckets: MonthBucket[] = [];
  for (let monthNumber = 1; monthNumber <= lastMonth; monthNumber += 1) {
    const month = `${year}-${String(monthNumber).padStart(2, "0")}`;
    const monthStart = `${month}-01`;
    const calendarEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
    buckets.push({
      month,
      monthStart,
      cutoff: calendarEnd <= asOf ? calendarEnd : asOf,
      headcount: 0,
      started: 0,
      ended: 0,
      absenceDays: 0,
      absenceByType: new Map(),
    });
  }
  return buckets;
}

/**
 * Wybiera umowę reprezentującą osobę w dniu `asOf`: najpierw spośród umów obejmujących ten dzień
 * (najpóźniejszy początek), a w przerwie wewnątrz ciągłego zatrudnienia najnowszą wcześniejszą umowę.
 */
function pickContractForAsOf(
  contracts: readonly WorkforceReportContract[],
  asOf: string,
): WorkforceReportContract | null {
  const covering = contracts.filter(
    (contract) => contract.startDate <= asOf && (contract.endDate === null || contract.endDate >= asOf),
  );
  if (covering.length > 0) {
    covering.sort((a, b) => {
      const startCmp = b.startDate.localeCompare(a.startDate);
      if (startCmp !== 0) return startCmp;
      if (a.endDate === null && b.endDate !== null) return -1;
      if (a.endDate !== null && b.endDate === null) return 1;
      if (a.endDate !== null && b.endDate !== null) {
        const endCmp = b.endDate.localeCompare(a.endDate);
        if (endCmp !== 0) return endCmp;
      }
      return b.id.localeCompare(a.id);
    });
    return covering[0]!;
  }

  const earlier = contracts.filter((contract) => contract.startDate <= asOf);
  if (earlier.length === 0) return null;
  earlier.sort((a, b) => {
    const endA = a.endDate ?? "";
    const endB = b.endDate ?? "";
    const endCmp = endB.localeCompare(endA);
    if (endCmp !== 0) return endCmp;
    const startCmp = b.startDate.localeCompare(a.startDate);
    if (startCmp !== 0) return startCmp;
    return b.id.localeCompare(a.id);
  });
  return earlier[0]!;
}

function formatAbsenceByType(counts: ReadonlyMap<LeaveType, number>): WorkforceReportAbsenceByType[] {
  return [...counts.entries()]
    .filter(([, days]) => days > 0)
    .sort((a, b) => b[1] - a[1] || LEAVE_TYPES.indexOf(a[0]) - LEAVE_TYPES.indexOf(b[0]))
    .map(([type, days]) => ({ type, days }));
}

function addToMap<K>(map: Map<K, number>, key: K, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

/** Wylicza roczny raport kadrowy bez imion, nazwisk i identyfikatorów pracowników. */
export function calculateWorkforceReport(input: WorkforceReportInput): WorkforceReport {
  const yearStart = `${input.year}-01-01`;
  const asOf = reportAsOfDate(input.year, input.today);
  const buckets = monthBuckets(input.year, asOf);
  const contractTypeCounts = new Map<ContractType, number>();
  const unitCounts = new Map<string | null, number>();
  let withoutContract = 0;

  for (const person of input.people) {
    if (person.active && person.removedOn === null && person.contracts.length === 0) {
      withoutContract += 1;
    }

    const effectiveContracts = person.contracts
      .map((contract) => ({
        id: contract.id,
        type: contract.type,
        startDate: contract.startDate,
        endDate: effectiveContractEndDate(contract.endDate, person.removedOn ?? undefined),
      }))
      .filter((contract) => contract.endDate === null || contract.endDate >= contract.startDate);

    if (effectiveContracts.length === 0) continue;

    const periods = groupContractsIntoEmployments(effectiveContracts);
    const contractById = new Map(effectiveContracts.map((contract) => [contract.id, contract]));

    for (const bucket of buckets) {
      const employedAtCutoff = periods.some(
        (period) => period.startDate <= bucket.cutoff && (period.lastDay === null || period.lastDay >= bucket.cutoff),
      );
      if (employedAtCutoff) bucket.headcount += 1;

      for (const period of periods) {
        if (period.startDate >= bucket.monthStart && period.startDate <= bucket.cutoff) {
          bucket.started += 1;
        }
        if (period.lastDay !== null && period.lastDay >= bucket.monthStart && period.lastDay <= bucket.cutoff) {
          bucket.ended += 1;
        }
      }
    }

    const activePeriod = periods.find(
      (period) => period.startDate <= asOf && (period.lastDay === null || period.lastDay >= asOf),
    );
    if (!activePeriod) continue;

    const periodContracts = activePeriod.contractIds
      .map((id) => contractById.get(id))
      .filter((contract): contract is WorkforceReportContract => contract !== undefined);
    const chosenContract = pickContractForAsOf(periodContracts, asOf);
    if (chosenContract) {
      addToMap(contractTypeCounts, chosenContract.type, 1);
    }

    const uniqueUnits = [...new Set(person.unitIds)];
    if (input.allowedUnitIds === null) {
      if (uniqueUnits.length === 0) {
        addToMap(unitCounts, null, 1);
      } else {
        for (const unitId of uniqueUnits) {
          addToMap(unitCounts, unitId, 1);
        }
      }
    } else {
      for (const unitId of uniqueUnits) {
        if (input.allowedUnitIds.has(unitId)) {
          addToMap(unitCounts, unitId, 1);
        }
      }
    }
  }

  const totalAbsenceByType = new Map<LeaveType, number>();
  if (input.absences !== null) {
    for (const request of input.absences.requests) {
      if (request.startDate > asOf || request.endDate < yearStart) continue;

      if (!leaveRequestNeedsSplitting(request, yearStart, asOf)) {
        const monthIndex = Number(request.startDate.slice(5, 7)) - 1;
        const bucket = buckets[monthIndex];
        if (!bucket) continue;
        bucket.absenceDays += request.workingDays;
        if (input.absences.includeByType && request.workingDays > 0) {
          addToMap(bucket.absenceByType, request.type, request.workingDays);
          addToMap(totalAbsenceByType, request.type, request.workingDays);
        }
        continue;
      }

      const clampedStart = request.startDate < yearStart ? yearStart : request.startDate;
      const clampedEnd = request.endDate > asOf ? asOf : request.endDate;
      if (clampedStart > clampedEnd) continue;

      const firstMonth = Number(clampedStart.slice(5, 7));
      const lastMonth = Number(clampedEnd.slice(5, 7));
      for (let monthNumber = firstMonth; monthNumber <= lastMonth; monthNumber += 1) {
        const bucket = buckets[monthNumber - 1];
        if (!bucket) continue;
        const partFrom = clampedStart > bucket.monthStart ? clampedStart : bucket.monthStart;
        const partTo = clampedEnd < bucket.cutoff ? clampedEnd : bucket.cutoff;
        const days = countWorkingDays(partFrom, partTo, request.schedule, input.absences.daysOff).workingDays;
        if (days <= 0) continue;
        bucket.absenceDays += days;
        if (input.absences.includeByType) {
          addToMap(bucket.absenceByType, request.type, days);
          addToMap(totalAbsenceByType, request.type, days);
        }
      }
    }
  }

  const showAbsences = input.absences !== null;
  const includeByType = input.absences?.includeByType ?? false;
  const months: WorkforceReportMonth[] = buckets.map((bucket) => ({
    month: bucket.month,
    headcount: bucket.headcount,
    started: bucket.started,
    ended: bucket.ended,
    absenceDays: showAbsences ? bucket.absenceDays : null,
    absenceDaysByType: includeByType ? formatAbsenceByType(bucket.absenceByType) : null,
  }));

  const totalStarted = months.reduce((sum, row) => sum + row.started, 0);
  const totalEnded = months.reduce((sum, row) => sum + row.ended, 0);
  const rawAverage = months.reduce((sum, row) => sum + row.headcount, 0) / months.length;
  const averageHeadcount = Math.round(rawAverage * 10) / 10;
  const turnoverPercent = rawAverage === 0 ? null : Math.round((totalEnded / rawAverage) * 1000) / 10;
  const totalAbsenceDays = showAbsences ? months.reduce((sum, row) => sum + (row.absenceDays ?? 0), 0) : null;

  const byContractType: WorkforceReportContractTypeCount[] = [...contractTypeCounts.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || CONTRACT_TYPES.indexOf(a[0]) - CONTRACT_TYPES.indexOf(b[0]))
    .map(([type, count]) => ({ type, count }));

  const namedUnits: WorkforceReportUnitCount[] = [];
  let withoutUnitCount = 0;
  for (const [unitId, count] of unitCounts.entries()) {
    if (count <= 0) continue;
    if (unitId === null) {
      withoutUnitCount = count;
    } else {
      namedUnits.push({ unitId, count });
    }
  }
  namedUnits.sort((a, b) => b.count - a.count || (a.unitId ?? "").localeCompare(b.unitId ?? ""));
  const byUnit: WorkforceReportUnitCount[] =
    withoutUnitCount > 0 ? [...namedUnits, { unitId: null, count: withoutUnitCount }] : namedUnits;

  return {
    year: input.year,
    asOf,
    unitId: input.unitId,
    months,
    totals: {
      started: totalStarted,
      ended: totalEnded,
      averageHeadcount,
      turnoverPercent,
      absenceDays: totalAbsenceDays,
      absenceDaysByType: includeByType ? formatAbsenceByType(totalAbsenceByType) : null,
    },
    byContractType,
    byUnit,
    withoutContract,
  };
}
