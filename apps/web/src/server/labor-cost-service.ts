import "server-only";
import { createHash } from "node:crypto";
import {
  hirahrLaborCostMonthPublished,
  hirahrLaborCostMonthResourceId,
  splitHirahrLaborCostMonth,
} from "@monorise-team/events";
import type { PermissionSnapshot } from "@monorise-team/permissions";
import {
  HIRAHR_PERMISSIONS,
  LABOR_COST_CONTRACT_GROUPS,
  PublishLaborCostsInput,
  Salary,
  UpdateCostUnitInput,
  UpdateLaborCostSettingsInput,
  type EmployeeCostUnit,
  type LaborCostMissingReason,
  type LaborCostMonth,
  type LaborCostPeople,
  type LaborCostProject,
  type LaborCostPublication,
  type LaborCostSettings,
  type LaborCostUnit,
  type Unit,
} from "@hirahr/contracts";
import { uuidv7, withUser, type Tx } from "@hirahr/db";
import { flushAbsenceOutbox, HIRAHR_EVENT_SOURCE, writeOutboxEnvelope } from "./absence-events";
import { ApiFailure } from "./api";
import { recordAuditEntry, type AuditEntryOptions } from "./audit-log";
import type { Caller } from "./auth";
import { requireCompanyDaysOff } from "./company-calendar";
import { getOrganizationDirectory, listOrganizationUnits, type OrganizationDirectory } from "./core-directory";
import { getDb } from "./db";
import { decryptField } from "./field-encryption";
import {
  laborCostTotals,
  personCost,
  surchargeGroup,
  type CostContract,
  type LaborCostTotals,
  type PersonCost,
  type Surcharges,
} from "./labor-cost-calc";
import { StoredProjectMinutes } from "./labor-cost-events";
import { requireVisiblePerson } from "./people-access";
import { toIsoDate, todayInPoland } from "./people-service";
import { assertOrganizationWidePermission, canOrganizationWide } from "./permissions";
import { assertPersonWritable } from "./person-removals";
import { assertMonthEnded, comparePersons, monthBounds, shiftMonth, StoredDays, toPerson } from "./timesheet-service";

/**
 * Koszty pracy (K-19, ADR-0128). Koszt osoby powstaje w chwili liczenia i nigdzie się nie zapisuje.
 *
 * Kto co widzi:
 * - sumy od trzech osób, listę braków i przekazanie miesiąca: `hirahr.labor_costs.manage` w zakresie całej firmy,
 * - koszt pojedynczych osób: dodatkowo `hirahr.sensitive.read`, a każde pokazanie zostawia wpis w dzienniku dostępu,
 * - narzuty i jednostkę kosztów zmienia też tylko osoba z `hirahr.sensitive.read`, bo z różnicy sum przed zmianą i po
 *   niej dałoby się wyliczyć cudzą pensję.
 */

export const LABOR_COSTS_PUBLISHED_ACTION = "hirahr.labor_costs.published";
export const LABOR_COST_RESOURCE_TYPE = "labor_cost_month";
export const TOO_FEW_PEOPLE_MESSAGE =
  "Koszt w tym miesiącu mają mniej niż trzy osoby. Taka suma zdradzałaby czyjąś pensję, więc nie można jej przekazać.";
export const LABOR_COSTS_CHANGED_MESSAGE =
  "Dane zmieniły się od otwarcia tego ekranu. Sprawdź nowe sumy i przekaż miesiąc jeszcze raz.";

const MANAGE = HIRAHR_PERMISSIONS.keys["labor_costs.manage"];
const READ_SENSITIVE = HIRAHR_PERMISSIONS.keys["sensitive.read"];

function assertSensitiveRead(snapshot: PermissionSnapshot, message: string): void {
  if (!canOrganizationWide(snapshot, READ_SENSITIVE)) throw new ApiFailure(403, "PERMISSION_DENIED", message);
}

// ── Dane miesiąca ───────────────────────────────────────────────────────────

/**
 * Umowy wszystkich osób. Wynagrodzenie odszyfrowujemy tylko w umowach, które wchodzą do kosztów tego miesiąca.
 *
 * Umowy osoby, której dane usunięto (ADR-0120), zostają bez zmian do końca terminu przechowywania i nikt nie dopisze im
 * daty końca. Dlatego dla kosztów kończą się najpóźniej w dniu usunięcia.
 */
async function loadContracts(tx: Tx, organizationId: string, month: string): Promise<Map<string, CostContract[]>> {
  const start = toIsoDate(monthBounds(month).start)!;
  const end = toIsoDate(monthBounds(month).end)!;
  const removals = await tx.personRemoval.findMany({
    where: { organizationId },
    select: { employeeId: true, createdAt: true },
  });
  const removedOn = new Map(removals.map((row) => [row.employeeId, todayInPoland(row.createdAt)]));
  const rows = await tx.employmentContract.findMany({
    select: { id: true, employeeId: true, type: true, startDate: true, endDate: true, salaryEncrypted: true },
  });
  const contracts = new Map<string, CostContract[]>();
  for (const row of rows) {
    const startDate = toIsoDate(row.startDate)!;
    const removed = removedOn.get(row.employeeId);
    const signedEnd = toIsoDate(row.endDate);
    const endDate = removed && (signedEnd === null || removed < signedEnd) ? removed : signedEnd;
    const inMonth = startDate <= end && (endDate === null || endDate >= start);
    const salary =
      inMonth && surchargeGroup(row.type) !== null && row.salaryEncrypted !== null
        ? Salary.parse(
            JSON.parse(decryptField(row.salaryEncrypted, { organizationId, recordId: row.id, field: "salary" })),
          )
        : null;
    const list = contracts.get(row.employeeId) ?? [];
    list.push({ type: row.type, startDate, endDate, salary });
    contracts.set(row.employeeId, list);
  }
  return contracts;
}

async function loadMonthRows(tx: Tx, organizationId: string, month: string) {
  return {
    contracts: await loadContracts(tx, organizationId, month),
    timesheets: await tx.employeeTimesheet.findMany({
      where: { month, state: "APPROVED" },
      select: { employeeId: true, days: true },
    }),
    projectMonths: await tx.employeeProjectMonth.findMany({
      where: { month },
      select: { employeeId: true, projects: true, otherMinutes: true },
    }),
    costUnits: await tx.employeeCostUnit.findMany({ select: { employeeId: true, unitId: true } }),
    settings: await tx.laborCostSettings.findFirst(),
    publication: await tx.laborCostPublication.findFirst({ where: { month } }),
  };
}

interface CalculatedMonth {
  readonly snapshot: PermissionSnapshot;
  readonly directory: OrganizationDirectory;
  readonly units: readonly Unit[];
  readonly surcharges: Surcharges;
  readonly costs: readonly PersonCost[];
  readonly missing: readonly { employeeId: string; reason: LaborCostMissingReason }[];
  /** Osoby z kosztem w kilku jednostkach: ich jednostki i wybrana jednostka kosztów. */
  readonly severalUnits: readonly { employeeId: string; units: readonly Unit[]; costUnitId: string | null }[];
  readonly unitOf: ReadonlyMap<string, string | null>;
  readonly totals: LaborCostTotals | null;
  readonly publication: Awaited<ReturnType<typeof loadMonthRows>>["publication"];
}

async function calculateMonth(caller: Caller, month: string, today: string): Promise<CalculatedMonth> {
  const snapshot = await assertOrganizationWidePermission(caller, MANAGE);
  assertMonthEnded(month, today);
  const { organizationId } = caller;
  const { start, end } = monthBounds(month);
  const [directory, units, daysOff, rows] = await Promise.all([
    getOrganizationDirectory(organizationId),
    listOrganizationUnits(organizationId),
    requireCompanyDaysOff(organizationId, toIsoDate(start)!, toIsoDate(end)!),
    withUser(getDb(), caller, (tx) => loadMonthRows(tx, organizationId, month)),
  ]);

  const surcharges: Surcharges = {
    EMPLOYMENT: rows.settings?.employmentSurchargeBp ?? null,
    MANDATE: rows.settings?.mandateSurchargeBp ?? null,
    SPECIFIC_TASK: rows.settings?.specificTaskSurchargeBp ?? null,
  };
  const timesheets = new Map(rows.timesheets.map((row) => [row.employeeId, StoredDays.parse(row.days)]));
  const projectMonths = new Map(rows.projectMonths.map((row) => [row.employeeId, row]));
  const chosenUnits = new Map(rows.costUnits.map((row) => [row.employeeId, row.unitId]));
  const unitById = new Map(units.map((unit) => [unit.id, unit]));

  const costs: PersonCost[] = [];
  const missing: { employeeId: string; reason: LaborCostMissingReason }[] = [];
  const severalUnits: CalculatedMonth["severalUnits"][number][] = [];
  const unitOf = new Map<string, string | null>();
  for (const employeeId of new Set([...directory.people.keys(), ...rows.contracts.keys()])) {
    const projects = projectMonths.get(employeeId);
    const result = personCost(
      {
        employeeId,
        active: directory.people.get(employeeId)?.status === "ACTIVE",
        contracts: rows.contracts.get(employeeId) ?? [],
        timesheet: timesheets.get(employeeId) ?? null,
        schedule: directory.scheduleByEmployee.get(employeeId) ?? null,
        projects: projects ? StoredProjectMinutes.parse(projects.projects) : [],
        otherTaskMinutes: projects?.otherMinutes ?? 0,
      },
      month,
      surcharges,
      daysOff,
    );
    if (!result) continue;
    if (result.kind === "MISSING") {
      missing.push({ employeeId, reason: result.reason });
      continue;
    }
    costs.push(result.cost);
    const own = (directory.unitsByEmployee.get(employeeId) ?? []).flatMap((id) => unitById.get(id) ?? []);
    if (own.length <= 1) {
      unitOf.set(employeeId, own[0]?.id ?? null);
      continue;
    }
    const chosen = chosenUnits.get(employeeId);
    const costUnitId = own.find((unit) => unit.id === chosen)?.id ?? null;
    unitOf.set(employeeId, costUnitId);
    severalUnits.push({
      employeeId,
      units: own.sort((a, b) => a.name.localeCompare(b.name, "pl")),
      costUnitId,
    });
  }

  return {
    snapshot,
    directory,
    units,
    surcharges,
    costs,
    missing,
    severalUnits,
    unitOf,
    totals: laborCostTotals(costs, unitOf, units, missing.length),
    publication: rows.publication,
  };
}

// ── Widok miesiąca ──────────────────────────────────────────────────────────

/** Skrót sum: ten sam dla tych samych kwot i liczb osób, niezależnie od nazw jednostek i projektów. */
function fingerprintOf(totals: LaborCostTotals): string {
  const canonical = [
    totals.amountMinor,
    totals.employeeCount,
    totals.missingCount,
    totals.units.map((row) => [row.unitId, row.amountMinor, row.employeeCount, row.includesSmaller]),
    totals.projects.map((row) => [
      row.kind,
      row.projectId,
      row.amountMinor,
      row.minutes,
      row.employeeCount,
      row.includesSmaller,
    ]),
  ];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Drzewo jednostek z sumami razem z podległymi; koszt bez jednostki jest na końcu. */
function unitRows(totals: LaborCostTotals, units: readonly Unit[]): LaborCostUnit[] {
  const own = new Map(totals.units.map((row) => [row.unitId, row]));
  const known = new Set(units.map((unit) => unit.id));
  const children = new Map<string | null, Unit[]>();
  for (const unit of units) {
    const parent = unit.parentId !== null && known.has(unit.parentId) ? unit.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), unit]);
  }
  const visit = (parentId: string | null, depth: number): LaborCostUnit[] =>
    (children.get(parentId) ?? []).flatMap((unit) => {
      const below = visit(unit.id, depth + 1);
      const direct = below.filter((row) => row.depth === depth + 1);
      const row = own.get(unit.id);
      if (!row && below.length === 0) return [];
      return [
        {
          unitId: unit.id,
          name: unit.name,
          depth,
          totalMinor: direct.reduce((sum, child) => sum + child.totalMinor, row?.amountMinor ?? 0),
          employeeCount: direct.reduce((sum, child) => sum + child.employeeCount, row?.employeeCount ?? 0),
          includesSmaller: row?.includesSmaller ?? false,
        },
        ...below,
      ];
    });
  const company = own.get(null);
  return [
    ...visit(null, 0),
    ...(company
      ? [
          {
            unitId: null,
            name: null,
            depth: 0,
            totalMinor: company.amountMinor,
            employeeCount: company.employeeCount,
            includesSmaller: company.includesSmaller,
          },
        ]
      : []),
  ];
}

async function projectNames(caller: Caller, projectIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (projectIds.length === 0) return new Map();
  const rows = await withUser(getDb(), caller, (tx) =>
    tx.kivotasksProject.findMany({
      where: { projectId: { in: [...new Set(projectIds)] } },
      select: { projectId: true, name: true },
    }),
  );
  return new Map(rows.map((row) => [row.projectId, row.name]));
}

/** Projekty od najdroższego, a na końcu „Inne projekty” i czas poza projektami. */
function projectRows(totals: LaborCostTotals, names: ReadonlyMap<string, string>): LaborCostProject[] {
  const rows = totals.projects.map((row) => ({
    ...row,
    name: row.projectId === null ? null : (names.get(row.projectId) ?? null),
  }));
  const order = { PROJECT: 0, OTHER_PROJECTS: 1, OUTSIDE_PROJECTS: 2 } as const;
  return rows.sort((a, b) => order[a.kind] - order[b.kind] || b.amountMinor - a.amountMinor);
}

export interface LaborCostOptions {
  now?: Date;
  audit?: AuditEntryOptions;
}

/** Sumy miesiąca dokładnie takie, jakie dostanie FynraFinance, oraz lista braków (`GET /labor-costs/{month}`). */
export async function getLaborCostMonth(
  caller: Caller,
  month: string,
  options: LaborCostOptions = {},
): Promise<LaborCostMonth> {
  const today = todayInPoland(options.now);
  const { directory, units, surcharges, costs, missing, severalUnits, totals, publication } = await calculateMonth(
    caller,
    month,
    today,
  );
  const names = await projectNames(
    caller,
    (totals?.projects ?? []).flatMap((row) => row.projectId ?? []),
  );
  const fingerprint = totals && fingerprintOf(totals);
  const groups = new Set(costs.flatMap((cost) => cost.contractTypes.map(surchargeGroup)));
  const nextMonth = shiftMonth(month, 1);
  return {
    month,
    previousMonth: shiftMonth(month, -1),
    nextMonth: nextMonth < today.slice(0, 7) ? nextMonth : null,
    sums: totals && {
      amountMinor: totals.amountMinor,
      employeeCount: totals.employeeCount,
      units: unitRows(totals, units),
      projects: projectRows(totals, names),
      fingerprint: fingerprint!,
    },
    withoutSurcharge: LABOR_COST_CONTRACT_GROUPS.filter((group) => groups.has(group) && surcharges[group] === null),
    missing: missing
      .map(({ employeeId, reason }) => ({ person: toPerson(directory, employeeId), reason }))
      .sort(comparePersons),
    severalUnits: severalUnits
      .map(({ employeeId, units: own, costUnitId }) => ({
        person: toPerson(directory, employeeId),
        units: own.map(({ id, name }) => ({ id, name })),
        costUnitId,
      }))
      .sort(comparePersons),
    publication: publication && {
      ...publicationView(publication, directory),
      changed: publication.fingerprint !== fingerprint,
    },
  };
}

function publicationView(
  row: NonNullable<CalculatedMonth["publication"]>,
  directory: OrganizationDirectory,
): Omit<LaborCostPublication, "changed"> {
  return {
    revision: row.revision,
    publishedAt: row.publishedAt.toISOString(),
    publishedBy: directory.peopleByAccount.get(row.publishedByAccountId)?.fullName ?? "Nieznana osoba",
    employeeCount: row.employeeCount,
    missingCount: row.missingCount,
  };
}

/**
 * Koszt pojedynczych osób (`GET /labor-costs/{month}/people`). To dane wrażliwe: każda pokazana osoba dostaje wpis
 * w dzienniku dostępu, zanim oddamy odpowiedź.
 */
export async function listLaborCostPeople(
  caller: Caller,
  month: string,
  options: LaborCostOptions = {},
): Promise<LaborCostPeople> {
  const { snapshot, directory, units, costs, unitOf } = await calculateMonth(caller, month, todayInPoland(options.now));
  assertSensitiveRead(snapshot, "Koszt pojedynczych osób widzą tylko osoby z podglądem danych wrażliwych");
  if (costs.length > 0) {
    await withUser(getDb(), caller, (tx) =>
      tx.sensitiveAccessLog.createMany({
        data: costs.map(({ employeeId }) => ({
          id: uuidv7(),
          organizationId: caller.organizationId,
          actorAccountId: caller.accountId,
          employeeId,
          action: "READ" as const,
          fields: ["salary"],
        })),
      }),
    );
  }
  const names = await projectNames(
    caller,
    costs.flatMap((cost) => cost.projects.map((project) => project.projectId)),
  );
  const unitById = new Map(units.map((unit) => [unit.id, unit]));
  return {
    month,
    people: costs
      .map((cost) => {
        const unit = unitById.get(unitOf.get(cost.employeeId) ?? "");
        return {
          person: toPerson(directory, cost.employeeId),
          contractTypes: [...cost.contractTypes],
          unit: unit ? { id: unit.id, name: unit.name } : null,
          amountMinor: cost.amountMinor,
          surchargeMinor: cost.surchargeMinor,
          minutes: cost.minutes,
          projects: cost.projects
            .map((project) => ({ ...project, name: names.get(project.projectId) ?? null }))
            .sort((a, b) => b.amountMinor - a.amountMinor),
        };
      })
      .sort(comparePersons),
  };
}

// ── Przekazanie do FynraFinance ─────────────────────────────────────────────

/**
 * Przekazuje sumy miesiąca do FynraFinance (`POST /labor-costs/{month}/publications`) zdarzeniem skierowanym tylko do
 * niej. Wymaga skrótu sum z ekranu, więc nikt nie przekaże innych kwot, niż widzi. Najpierw wpis w dzienniku firmy
 * (kto, miesiąc i liczba osób, bez kwot), a wersja miesiąca i zdarzenia powstają razem w jednej transakcji.
 */
export async function publishLaborCosts(
  caller: Caller,
  month: string,
  raw: unknown,
  options: LaborCostOptions = {},
): Promise<LaborCostPublication> {
  const { fingerprint } = PublishLaborCostsInput.parse(raw);
  const now = options.now ?? new Date();
  const { directory, totals } = await calculateMonth(caller, month, todayInPoland(now));
  if (!totals) throw new ApiFailure(422, "VALIDATION_FAILED", TOO_FEW_PEOPLE_MESSAGE);
  if (fingerprint !== fingerprintOf(totals)) throw new ApiFailure(409, "CONFLICT", LABOR_COSTS_CHANGED_MESSAGE);

  const { organizationId, accountId } = caller;
  const { employeeCount, missingCount } = totals;
  await recordAuditEntry(
    {
      organizationId,
      action: LABOR_COSTS_PUBLISHED_ACTION,
      resourceType: LABOR_COST_RESOURCE_TYPE,
      resourceId: month,
      actorAccountId: accountId,
      metadata: { month, employees: employeeCount, missing: missingCount },
    },
    options.audit,
  );

  const publication = await withUser(getDb(), caller, async (tx) => {
    const data = { fingerprint, employeeCount, missingCount, publishedAt: now, publishedByAccountId: accountId };
    const row = await tx.laborCostPublication.upsert({
      where: { organizationId_month: { organizationId, month } },
      create: { organizationId, month, revision: 1, ...data },
      update: { ...data, revision: { increment: 1 } },
    });
    for (const part of splitHirahrLaborCostMonth({ month, revision: row.revision, ...totals })) {
      const envelope = hirahrLaborCostMonthPublished.create({
        id: uuidv7(),
        source: HIRAHR_EVENT_SOURCE,
        organizationId,
        resourceType: LABOR_COST_RESOURCE_TYPE,
        resourceId: hirahrLaborCostMonthResourceId(month, part.part),
        resourceVersion: row.revision,
        occurredAt: now,
        data: part,
      });
      await writeOutboxEnvelope(tx, organizationId, envelope);
    }
    return row;
  });
  await flushAbsenceOutbox({ organizationId });
  return { ...publicationView(publication, directory), changed: false };
}

// ── Ustawienia ──────────────────────────────────────────────────────────────

const toPercent = (basisPoints: number | null | undefined) =>
  basisPoints === null || basisPoints === undefined ? null : String(basisPoints / 100);
const toBasisPoints = (percent: string | null) => (percent === null ? null : Math.round(Number(percent) * 100));

export async function getLaborCostSettings(caller: Caller): Promise<LaborCostSettings> {
  await assertOrganizationWidePermission(caller, MANAGE);
  const row = await withUser(getDb(), caller, (tx) => tx.laborCostSettings.findFirst());
  return {
    employmentPercent: toPercent(row?.employmentSurchargeBp),
    mandatePercent: toPercent(row?.mandateSurchargeBp),
    specificTaskPercent: toPercent(row?.specificTaskSurchargeBp),
  };
}

export async function updateLaborCostSettings(caller: Caller, raw: unknown): Promise<LaborCostSettings> {
  const snapshot = await assertOrganizationWidePermission(caller, MANAGE);
  assertSensitiveRead(snapshot, "Narzuty zmieniają tylko osoby z podglądem danych wrażliwych");
  const input = UpdateLaborCostSettingsInput.parse(raw);
  const { organizationId, accountId } = caller;
  const data = {
    employmentSurchargeBp: toBasisPoints(input.employmentPercent),
    mandateSurchargeBp: toBasisPoints(input.mandatePercent),
    specificTaskSurchargeBp: toBasisPoints(input.specificTaskPercent),
    updatedByAccountId: accountId,
  };
  await withUser(getDb(), caller, (tx) =>
    tx.laborCostSettings.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: data,
    }),
  );
  return getLaborCostSettings(caller);
}

/** Wybiera jednostkę kosztów osoby spośród jej własnych jednostek (`PUT /labor-costs/cost-units/{employeeId}`). */
export async function updateCostUnit(caller: Caller, employeeId: string, raw: unknown): Promise<EmployeeCostUnit> {
  const snapshot = await assertOrganizationWidePermission(caller, MANAGE);
  assertSensitiveRead(snapshot, "Jednostkę kosztów wybierają tylko osoby z podglądem danych wrażliwych");
  const { unitId } = UpdateCostUnitInput.parse(raw);
  const { organizationId, accountId } = caller;
  const directory = await getOrganizationDirectory(organizationId);
  await requireVisiblePerson(directory, organizationId, employeeId);
  if (unitId !== null && !directory.unitsByEmployee.get(employeeId)?.includes(unitId)) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "Niepoprawne dane", [
      { field: "unitId", message: "Wybierz jedną z jednostek tej osoby" },
    ]);
  }
  await withUser(getDb(), caller, async (tx) => {
    await assertPersonWritable(tx, organizationId, employeeId);
    if (unitId === null) {
      await tx.employeeCostUnit.deleteMany({ where: { organizationId, employeeId } });
      return;
    }
    const data = { unitId, updatedByAccountId: accountId };
    await tx.employeeCostUnit.upsert({
      where: { organizationId_employeeId: { organizationId, employeeId } },
      create: { organizationId, employeeId, ...data },
      update: data,
    });
  });
  return { employeeId, unitId };
}
