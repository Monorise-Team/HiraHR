import "server-only";
import type { PermissionSnapshot } from "@monorise-team/permissions";
import {
  CursorQuery,
  EMPLOYMENT_CONTRACT_TYPES,
  EmployeeTimesheetDay,
  HIRAHR_PERMISSIONS,
  TimesheetTotals,
  type CompanyTimesheetMonth,
  type EmployeeTimesheet,
  type EmployeeTimesheetDetails,
  type LeaveType,
  type PaginatedResult,
  type TimesheetExportQuery,
  type TimesheetPerson,
  type TimesheetState,
  type TimesheetWaitingReason,
} from "@hirahr/contracts";
import { withUser, type Tx } from "@hirahr/db";
import { z } from "zod";
import { LEAVE_TYPE_LABELS } from "@/lib/leave-format";
import { ApiFailure } from "./api";
import { recordAuditEntry, type AuditEntryOptions } from "./audit-log";
import type { Caller } from "./auth";
import { getOrganizationDirectory, type OrganizationDirectory } from "./core-directory";
import { csvDocument, csvText, csvValue } from "./csv";
import { getDb } from "./db";
import { leaveAccessFor } from "./leave-access";
import { isVisibleStatus, loadPersonContext } from "./people-access";
import { decodeCursor, encodeCursor, fromIsoDate, queryRecord, toIsoDate, todayInPoland } from "./people-service";
import { assertOrganizationWidePermission } from "./permissions";

/**
 * Ewidencja czasu pracy (K-11, ADR-0122): miesiące zatwierdzone w TimoTime.
 *
 * Kto co widzi:
 * - miesiące osoby widzi ona sama i osoby z `hirahr.employees.read` w jej zakresie (te same zasady co kartoteka),
 * - rodzaj nieobecności widzi ten, kto widzi wnioski tej osoby, a zwolnienie lekarskie tylko sama osoba i kadry
 *   z `leave.manage` w zakresie całej firmy; inni, także operator w trybie wsparcia (ADR-0119), dostają samą
 *   nieobecność,
 * - zestawienie firmy i CSV wymagają `hirahr.timesheets.export` w zakresie całej firmy, a pobranie pliku zostawia
 *   wpis w dzienniku firmy.
 */

export const TIMESHEET_NOT_FOUND_MESSAGE = "Nie ma zatwierdzonego czasu pracy za ten miesiąc";
export const TIMESHEETS_EXPORTED_ACTION = "hirahr.timesheets.exported";
const UNKNOWN_PERSON = { firstName: "", lastName: "Nieznana osoba" } as const;

// ── Miesiące ────────────────────────────────────────────────────────────────

/** Miesiąc przesunięty o podaną liczbę miesięcy, np. `2026-01` i `-1` to `2025-12`. */
export function shiftMonth(month: string, by: number): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
}

export function monthBounds(month: string): { start: Date; end: Date } {
  const start = fromIsoDate(`${month}-01`);
  return { start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)) };
}

/** Zestawienia i koszty pracy obejmują tylko miesiące, które się skończyły (według polskiego dnia). */
export function assertMonthEnded(month: string, today: string): void {
  if (month >= today.slice(0, 7)) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Ten miesiąc jeszcze się nie skończył", [
      { field: "month", message: "Wybierz miesiąc, który się skończył" },
    ]);
  }
}

// ── Widoki ──────────────────────────────────────────────────────────────────

export const StoredDays = z.array(EmployeeTimesheetDay.omit({ absenceType: true }));

const timesheetSelect = {
  employeeId: true,
  month: true,
  state: true,
  revision: true,
  totals: true,
  approvedAt: true,
  reopenedAt: true,
} as const;

interface TimesheetRow {
  employeeId: string;
  month: string;
  state: TimesheetState;
  revision: number;
  totals: unknown;
  approvedAt: Date | null;
  reopenedAt: Date | null;
}

function toTimesheetView(row: TimesheetRow): EmployeeTimesheet {
  return {
    month: row.month,
    state: row.state,
    revision: row.revision,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    reopenedAt: row.reopenedAt?.toISOString() ?? null,
    totals: row.totals === null ? null : TimesheetTotals.parse(row.totals),
  };
}

// ── Rodzaje nieobecności z wniosków HiraHR ──────────────────────────────────

interface LeavePeriod {
  type: LeaveType;
  from: string;
  to: string;
}

async function loadApprovedLeave(
  tx: Tx,
  month: string,
  employeeId?: string,
): Promise<ReadonlyMap<string, LeavePeriod[]>> {
  const { start, end } = monthBounds(month);
  const rows = await tx.leaveRequest.findMany({
    where: {
      status: "APPROVED",
      startDate: { lte: end },
      endDate: { gte: start },
      ...(employeeId ? { employeeId } : {}),
    },
    select: { employeeId: true, type: true, startDate: true, endDate: true },
  });
  const periods = new Map<string, LeavePeriod[]>();
  for (const row of rows) {
    const list = periods.get(row.employeeId) ?? [];
    list.push({ type: row.type, from: toIsoDate(row.startDate)!, to: toIsoDate(row.endDate)! });
    periods.set(row.employeeId, list);
  }
  return periods;
}

/** Dni miesiąca z rodzajem nieobecności, o ile osoba pytająca może go zobaczyć. */
function withAbsenceTypes(
  caller: Caller,
  snapshot: PermissionSnapshot,
  directory: OrganizationDirectory,
  employeeId: string,
  days: unknown,
  leave: readonly LeavePeriod[],
): EmployeeTimesheetDay[] {
  const access = leaveAccessFor(caller, snapshot, employeeId, directory.unitsByEmployee.get(employeeId) ?? []);
  return StoredDays.parse(days).map((day) => {
    const type = day.absent
      ? leave.find((period) => period.from <= day.date && day.date <= period.to)?.type
      : undefined;
    const visible = type !== undefined && access.canView && (type !== "SICK" || access.canSeeSick);
    return { ...day, absenceType: visible ? type : null };
  });
}

// ── Czas pracy osoby ────────────────────────────────────────────────────────

/** Miesiące czasu pracy osoby od najnowszego (`GET /people/{employeeId}/timesheets`). */
export async function listEmployeeTimesheets(
  caller: Caller,
  employeeId: string,
  searchParams: URLSearchParams,
): Promise<PaginatedResult<EmployeeTimesheet>> {
  const query = CursorQuery.parse(queryRecord(searchParams));
  await loadPersonContext(caller, employeeId);
  const cursor = decodeCursor(
    query.cursor,
    (value): value is { m: string } =>
      typeof value === "object" && value !== null && /^\d{4}-\d{2}$/.test(String((value as { m?: unknown }).m)),
  );
  const rows = await withUser(getDb(), caller, (tx) =>
    tx.employeeTimesheet.findMany({
      where: { employeeId, ...(cursor ? { month: { lt: cursor.m } } : {}) },
      orderBy: { month: "desc" },
      take: query.limit + 1,
      select: timesheetSelect,
    }),
  );
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toTimesheetView),
    nextCursor: rows.length > query.limit && last ? encodeCursor({ m: last.month }) : null,
  };
}

/** Jeden miesiąc osoby dzień po dniu (`GET /people/{employeeId}/timesheets/{month}`). */
export async function getEmployeeTimesheet(
  caller: Caller,
  employeeId: string,
  month: string,
): Promise<EmployeeTimesheetDetails> {
  const context = await loadPersonContext(caller, employeeId);
  const { row, leave } = await withUser(getDb(), caller, async (tx) => ({
    row: await tx.employeeTimesheet.findFirst({
      where: { employeeId, month },
      select: { ...timesheetSelect, days: true },
    }),
    // Rodzaj nieobecności to dane o zdrowiu i rodzinie, więc dla operatora nawet ich nie wczytujemy
    leave: caller.support ? new Map<string, LeavePeriod[]>() : await loadApprovedLeave(tx, month, employeeId),
  }));
  if (!row) throw new ApiFailure(404, "NOT_FOUND", TIMESHEET_NOT_FOUND_MESSAGE);
  return {
    ...toTimesheetView(row),
    days:
      row.days === null
        ? []
        : withAbsenceTypes(
            caller,
            context.snapshot,
            context.directory,
            employeeId,
            row.days,
            leave.get(employeeId) ?? [],
          ),
  };
}

// ── Zestawienie firmy ───────────────────────────────────────────────────────

export interface TimesheetOptions {
  now?: Date;
  audit?: AuditEntryOptions;
}

export function toPerson(directory: OrganizationDirectory, employeeId: string): TimesheetPerson {
  const person = directory.people.get(employeeId);
  if (!person) return { employeeId, ...UNKNOWN_PERSON };
  // „Usunięta osoba #1” z Core w całości jako nazwisko, bo zestawienie pokazuje najpierw nazwisko, potem imię
  if (!isVisibleStatus(person.status)) return { employeeId, firstName: "", lastName: person.fullName };
  return { employeeId, firstName: person.firstName, lastName: person.lastName };
}

export function comparePersons(a: { person: TimesheetPerson }, b: { person: TimesheetPerson }): number {
  return (
    a.person.lastName.localeCompare(b.person.lastName, "pl") ||
    a.person.firstName.localeCompare(b.person.firstName, "pl") ||
    a.person.employeeId.localeCompare(b.person.employeeId)
  );
}

/**
 * Kto powinien mieć zatwierdzony miesiąc, a go nie ma:
 * - osoba z umową o pracę w HiraHR, która obejmuje choć jeden dzień miesiąca (także gdy odeszła w jego trakcie),
 * - osoba aktywna bez żadnej umowy w HiraHR, bo nie wiemy, od kiedy pracuje,
 * - każda osoba, której miesiąc otwarto ponownie.
 * Sama umowa cywilnoprawna nie wymaga ewidencji czasu pracy, więc nikt na nią nie czeka.
 */
async function findExpectedPeople(tx: Tx, directory: OrganizationDirectory, month: string): Promise<Set<string>> {
  const { start, end } = monthBounds(month);
  const contracts = await tx.employmentContract.findMany({
    select: { employeeId: true, type: true, startDate: true, endDate: true },
  });
  const withContract = new Set<string>();
  const employed = new Set<string>();
  for (const contract of contracts) {
    withContract.add(contract.employeeId);
    if (
      EMPLOYMENT_CONTRACT_TYPES.includes(contract.type) &&
      contract.startDate <= end &&
      (contract.endDate === null || contract.endDate >= start)
    ) {
      employed.add(contract.employeeId);
    }
  }
  const expected = new Set<string>();
  for (const person of directory.people.values()) {
    if (!isVisibleStatus(person.status)) continue;
    const { employeeId } = person;
    if (withContract.has(employeeId) ? employed.has(employeeId) : person.status === "ACTIVE") expected.add(employeeId);
  }
  return expected;
}

interface CompanyMonth {
  readonly snapshot: PermissionSnapshot;
  readonly directory: OrganizationDirectory;
  readonly view: CompanyTimesheetMonth;
}

async function loadCompanyMonth(caller: Caller, month: string, now: Date): Promise<CompanyMonth> {
  const snapshot = await assertOrganizationWidePermission(caller, HIRAHR_PERMISSIONS.keys["timesheets.export"]);
  const today = todayInPoland(now);
  assertMonthEnded(month, today);
  const directory = await getOrganizationDirectory(caller.organizationId);
  const { rows, expected } = await withUser(getDb(), caller, async (tx) => ({
    rows: await tx.employeeTimesheet.findMany({ where: { month }, select: timesheetSelect }),
    expected: await findExpectedPeople(tx, directory, month),
  }));

  const approved: CompanyTimesheetMonth["approved"] = [];
  const waiting = new Map<string, TimesheetWaitingReason>();
  for (const employeeId of expected) waiting.set(employeeId, "NOT_APPROVED");
  for (const row of rows) {
    const { state, revision, approvedAt, totals } = toTimesheetView(row);
    if (state === "APPROVED" && approvedAt && totals) {
      waiting.delete(row.employeeId);
      approved.push({ person: toPerson(directory, row.employeeId), revision, approvedAt, totals });
    } else {
      waiting.set(row.employeeId, "REOPENED");
    }
  }

  const nextMonth = shiftMonth(month, 1);
  return {
    snapshot,
    directory,
    view: {
      month,
      previousMonth: shiftMonth(month, -1),
      nextMonth: nextMonth < today.slice(0, 7) ? nextMonth : null,
      approved: approved.sort(comparePersons),
      waiting: [...waiting]
        .map(([employeeId, reason]) => ({ person: toPerson(directory, employeeId), reason }))
        .sort(comparePersons),
    },
  };
}

/** Zestawienie miesiąca firmy: osoby z sumami i osoby, które czekają na zatwierdzenie w TimoTime. */
export async function getCompanyTimesheetMonth(
  caller: Caller,
  month: string,
  options: TimesheetOptions = {},
): Promise<CompanyTimesheetMonth> {
  return (await loadCompanyMonth(caller, month, options.now ?? new Date())).view;
}

function personCells(person: TimesheetPerson): string[] {
  return [csvText(person.lastName), csvText(person.firstName)];
}

/** Jeden wiersz na osobę. Czekające osoby też są w pliku (bez liczb), żeby nikt nie zginął przy płacach. */
function summaryCsv({ month, approved, waiting }: CompanyTimesheetMonth): string {
  const rows = [
    ...approved.map(({ person, totals }) => ({
      person,
      cells: [
        "Zatwierdzony",
        totals.workMinutes,
        totals.normMinutes,
        totals.overtimeMinutes,
        totals.nightMinutes,
        totals.dayOffWorkMinutes,
        totals.absentDays,
      ],
    })),
    ...waiting.map(({ person }) => ({ person, cells: ["Czeka na zatwierdzenie", "", "", "", "", "", ""] })),
  ].sort(comparePersons);
  return csvDocument(
    [
      "Nazwisko",
      "Imię",
      "Miesiąc",
      "Stan miesiąca",
      "Czas pracy (min)",
      "Norma (min)",
      "Nadgodziny (min)",
      "Godziny nocne (min)",
      "Praca w dni wolne (min)",
      "Dni nieobecności",
    ],
    rows.map(({ person, cells }) => [...personCells(person), csvValue(month), ...cells.map((cell) => csvValue(cell))]),
  );
}

async function daysCsv(caller: Caller, { snapshot, directory, view }: CompanyMonth): Promise<string> {
  const { stored, leave } = await withUser(getDb(), caller, async (tx) => ({
    stored: await tx.employeeTimesheet.findMany({
      where: { month: view.month, state: "APPROVED" },
      select: { employeeId: true, revision: true, days: true },
    }),
    leave: await loadApprovedLeave(tx, view.month),
  }));
  const daysByEmployee = new Map(stored.map((row) => [row.employeeId, row.days]));
  return csvDocument(
    [
      "Nazwisko",
      "Imię",
      "Data",
      "Czas pracy (min)",
      "Norma (min)",
      "Nadgodziny (min)",
      "Godziny nocne (min)",
      "Dzień wolny",
      "Nieobecność",
      "Rodzaj nieobecności",
    ],
    view.approved.flatMap(({ person }) => {
      const { employeeId } = person;
      const days = daysByEmployee.get(employeeId) ?? [];
      return withAbsenceTypes(caller, snapshot, directory, employeeId, days, leave.get(employeeId) ?? []).map((day) => [
        ...personCells(person),
        csvValue(day.date),
        csvValue(day.workMinutes),
        csvValue(day.normMinutes),
        csvValue(day.overtimeMinutes),
        csvValue(day.nightMinutes),
        csvValue(day.dayOff ? "Tak" : "Nie"),
        csvValue(day.absent ? "Tak" : "Nie"),
        csvValue(day.absenceType ? LEAVE_TYPE_LABELS[day.absenceType] : ""),
      ]);
    }),
  );
}

/**
 * Zestawienie miesiąca do CSV dla programu płacowego albo biura rachunkowego. Wpis w dzienniku firmy powstaje przed
 * wydaniem pliku, a bez niego pobranie się nie udaje.
 */
export async function exportCompanyTimesheets(
  caller: Caller,
  month: string,
  query: TimesheetExportQuery,
  options: TimesheetOptions = {},
): Promise<Response> {
  const company = await loadCompanyMonth(caller, month, options.now ?? new Date());
  const csv = query.rows === "DAYS" ? await daysCsv(caller, company) : summaryCsv(company.view);
  await recordAuditEntry(
    {
      organizationId: caller.organizationId,
      action: TIMESHEETS_EXPORTED_ACTION,
      resourceType: "timesheet_month",
      resourceId: month,
      actorAccountId: caller.accountId,
      metadata: {
        month,
        rows: query.rows,
        approved: company.view.approved.length,
        waiting: company.view.waiting.length,
      },
    },
    options.audit,
  );
  return new Response(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="ewidencja-czasu-pracy-${month}${query.rows === "DAYS" ? "-dni" : ""}.csv"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
