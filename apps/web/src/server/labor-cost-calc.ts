import { HIRAHR_LABOR_COST_MIN_PEOPLE, type HirahrLaborCostMonth } from "@monorise-team/events";
import type { ContractType, LaborCostContractGroup, LaborCostMissingReason, Salary } from "@hirahr/contracts";
import { scheduledMinutes, type WeeklySchedule } from "@/lib/polish-calendar";

/**
 * Liczenie kosztów pracy (K-19, ADR-0128) bez bazy i bez Core: koszt osoby z umów, podział na projekty według czasu
 * oraz sumy na jednostki i projekty, w których żadna kwota nie obejmuje mniej niż trzech osób.
 * Kwoty są w groszach, a dzielenie idzie na liczbach całkowitych, żeby sumy zgadzały się co do grosza.
 */

const BASIS_POINTS = 10_000n;

export interface CostContract {
  readonly type: ContractType;
  /** Daty umowy włącznie (`RRRR-MM-DD`), `null` to umowa bezterminowa. */
  readonly startDate: string;
  readonly endDate: string | null;
  readonly salary: Salary | null;
}

export interface CostTimesheetDay {
  readonly date: string;
  readonly workMinutes: number;
  readonly normMinutes: number;
  readonly absent: boolean;
}

export interface CostPersonInput {
  readonly employeeId: string;
  /** Osoba jest dziś aktywna w Core. Bez umowy w HiraHR jej koszt jest nieznany, a nie zerowy. */
  readonly active: boolean;
  readonly contracts: readonly CostContract[];
  /** Dni miesiąca zatwierdzonego w TimoTime, `null` bez zatwierdzenia (także po ponownym otwarciu). */
  readonly timesheet: readonly CostTimesheetDay[] | null;
  readonly schedule: WeeklySchedule | null;
  /** Czas na zadaniach z KivoTasks. */
  readonly projects: readonly { readonly projectId: string; readonly minutes: number }[];
  readonly otherTaskMinutes: number;
}

/** Narzuty w punktach bazowych (20,48% to 2048), `null` bez wpisanego procentu. */
export type Surcharges = Readonly<Record<LaborCostContractGroup, number | null>>;

export interface PersonCost {
  readonly employeeId: string;
  readonly amountMinor: number;
  readonly surchargeMinor: number;
  readonly contractTypes: readonly ContractType[];
  /** Czas, przez który dzielimy koszt. */
  readonly minutes: number;
  readonly projects: readonly { readonly projectId: string; readonly minutes: number; readonly amountMinor: number }[];
  readonly outside: { readonly minutes: number; readonly amountMinor: number };
}

export type PersonCostResult =
  | { readonly kind: "COST"; readonly cost: PersonCost }
  | { readonly kind: "MISSING"; readonly reason: LaborCostMissingReason };

/** Grupa narzutu umowy; `null` dla B2B, które nie jest kosztem pracy. */
export function surchargeGroup(type: ContractType): LaborCostContractGroup | null {
  if (type === "B2B") return null;
  return type === "MANDATE" || type === "SPECIFIC_TASK" ? type : "EMPLOYMENT";
}

/** Dni miesiąca `RRRR-MM` jako daty. */
export function monthDates(month: string): string[] {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const count = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return Array.from({ length: count }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
}

/** Kwota z umowy (`"8500.00"`) w groszach. */
export function toMinor(amount: string): number {
  const [whole, fraction = ""] = amount.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

/** Dzielenie z zaokrągleniem połówek w górę. */
function divideRounded(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/**
 * Dzieli kwotę proporcjonalnie do wag, bez gubienia groszy: najpierw część całkowita, a pozostałe grosze po jednym
 * tam, gdzie reszta z dzielenia jest największa. Same zera w wagach dają same zera.
 */
export function splitAmount(amountMinor: number, weights: readonly number[]): number[] {
  const total = BigInt(weights.reduce((sum, weight) => sum + weight, 0));
  if (total === 0n) return weights.map(() => 0);
  const shares = weights.map((weight, index) => {
    const product = BigInt(amountMinor) * BigInt(weight);
    return { index, amount: Number(product / total), rest: product % total };
  });
  let left = amountMinor - shares.reduce((sum, share) => sum + share.amount, 0);
  const amounts = shares.map((share) => share.amount);
  const byRest = [...shares].sort((a, b) => (a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1));
  for (const share of byRest) {
    if (left <= 0) break;
    amounts[share.index]! += 1;
    left -= 1;
  }
  return amounts;
}

// ── Koszt osoby ─────────────────────────────────────────────────────────────

function covers(contract: CostContract, date: string): boolean {
  return contract.startDate <= date && (contract.endDate === null || date <= contract.endDate);
}

/**
 * Koszt osoby w miesiącu. `null`, gdy osoba nie ma w tym miesiącu kosztu pracy (np. sama umowa B2B, brak umowy w tych
 * dniach albo zero przepracowanych godzin). Jeden brak wyklucza całą osobę: częściowa kwota wyglądałaby jak pełna.
 */
export function personCost(
  person: CostPersonInput,
  month: string,
  surcharges: Surcharges,
  daysOff: ReadonlySet<string>,
): PersonCostResult | null {
  const dates = monthDates(month);
  // Brak umów albo same zakończone przed tym miesiącem: osoba dalej pracuje, więc brakuje nowej umowy
  const withoutContract = person.contracts.every(({ endDate }) => endDate !== null && endDate < dates[0]!);
  if (withoutContract) return person.active ? { kind: "MISSING", reason: "NO_CONTRACT" } : null;

  const inMonth = person.contracts
    .map((contract) => ({ contract, days: dates.filter((date) => covers(contract, date)) }))
    .filter(({ days }) => days.length > 0);
  const paid = inMonth.flatMap(({ contract, days }) => {
    const group = surchargeGroup(contract.type);
    return group === null ? [] : [{ contract, days, group }];
  });
  if (paid.length === 0) return null;

  const missing = (reason: LaborCostMissingReason): PersonCostResult => ({ kind: "MISSING", reason });
  if (paid.some(({ contract }) => contract.salary === null)) return missing("NO_SALARY");
  if (paid.some(({ contract }) => contract.salary!.currency !== "PLN")) return missing("FOREIGN_CURRENCY");

  const hourly = paid.filter(({ contract }) => contract.salary!.period === "HOUR");
  const overlapping = hourly.some(({ contract, days }) =>
    inMonth.some((other) => other.contract !== contract && days.some((date) => covers(other.contract, date))),
  );
  if (overlapping) return missing("OVERLAPPING_CONTRACTS");
  if (hourly.length > 0 && person.timesheet === null) return missing("NO_APPROVED_MONTH");

  let amountMinor = 0;
  let baseMinor = 0;
  for (const { contract, days, group } of paid) {
    const salary = contract.salary!;
    const rate = BigInt(toMinor(salary.amount));
    const covered = new Set(days);
    const worked = (person.timesheet ?? [])
      .filter((day) => covered.has(day.date))
      .reduce((sum, day) => sum + day.workMinutes, 0);
    const [part, whole] =
      salary.period === "HOUR" ? [BigInt(worked), 60n] : [BigInt(days.length), BigInt(dates.length)];
    const factor = BASIS_POINTS + BigInt(surcharges[group] ?? 0);
    amountMinor += divideRounded(rate * part * factor, whole * BASIS_POINTS);
    baseMinor += divideRounded(rate * part, whole);
  }
  if (amountMinor === 0) return null;

  const minutes = Math.max(workMinutes(person, paid, dates, daysOff), taskMinutes(person));
  return {
    kind: "COST",
    cost: {
      employeeId: person.employeeId,
      amountMinor,
      surchargeMinor: amountMinor - baseMinor,
      contractTypes: [...new Set(paid.map(({ contract }) => contract.type))],
      minutes,
      ...splitByProject(person, amountMinor, minutes),
    },
  };
}

function taskMinutes(person: CostPersonInput): number {
  return person.projects.reduce((sum, project) => sum + project.minutes, person.otherTaskMinutes);
}

/**
 * Czas pracy w miesiącu: z miesiąca zatwierdzonego w TimoTime, a bez niego norma z wymiaru pracy i kalendarza firmy
 * w dniach umowy. Przy pensji miesięcznej dzień nieobecności liczy się normą, bo firma płaci też za urlop, a jego
 * koszt nie należy do żadnego projektu.
 */
function workMinutes(
  person: CostPersonInput,
  paid: readonly { contract: CostContract; days: readonly string[] }[],
  dates: readonly string[],
  daysOff: ReadonlySet<string>,
): number {
  const coveredBy = (date: string) => paid.filter(({ contract }) => covers(contract, date));
  if (person.timesheet !== null) {
    return person.timesheet.reduce((sum, day) => {
      const contracts = coveredBy(day.date);
      if (contracts.length === 0) return sum;
      const paidLeave = day.absent && contracts.some(({ contract }) => contract.salary!.period === "MONTH");
      return sum + (paidLeave ? Math.max(day.workMinutes, day.normMinutes) : day.workMinutes);
    }, 0);
  }
  return dates.reduce(
    (sum, date) =>
      coveredBy(date).length === 0 || daysOff.has(date) ? sum : sum + scheduledMinutes(date, person.schedule),
    0,
  );
}

function splitByProject(
  person: CostPersonInput,
  amountMinor: number,
  minutes: number,
): Pick<PersonCost, "projects" | "outside"> {
  const projects = person.projects.filter((project) => project.minutes > 0);
  const outsideMinutes = minutes - projects.reduce((sum, project) => sum + project.minutes, 0);
  const amounts = splitAmount(amountMinor, [...projects.map((project) => project.minutes), outsideMinutes]);
  const rows = projects.map((project, index) => ({ ...project, amountMinor: amounts[index]! }));
  const kept = rows.filter((row) => row.amountMinor > 0);
  const keptMinutes = kept.reduce((sum, row) => sum + row.minutes, 0);
  const keptAmount = kept.reduce((sum, row) => sum + row.amountMinor, 0);
  return {
    projects: kept,
    // Czas tak krótki, że nie dał ani grosza, zostaje poza projektami razem z resztą kwoty
    outside: { minutes: minutes - keptMinutes, amountMinor: amountMinor - keptAmount },
  };
}

// ── Sumy na jednostki ───────────────────────────────────────────────────────

export interface CostUnitNode {
  readonly id: string;
  readonly parentId: string | null;
}

interface Group {
  amountMinor: number;
  minutes: number;
  people: Set<string>;
  includesSmaller: boolean;
}

function emptyGroup(): Group {
  return { amountMinor: 0, minutes: 0, people: new Set(), includesSmaller: false };
}

function addTo(target: Group, source: Group): void {
  target.amountMinor += source.amountMinor;
  target.minutes += source.minutes;
  for (const person of source.people) target.people.add(person);
}

function merge(target: Group, source: Group): void {
  addTo(target, source);
  target.includesSmaller = true;
}

/** Klucz pozycji całej firmy obok identyfikatorów jednostek. */
const COMPANY = "company";

const isTooSmall = (group: Group) => group.people.size > 0 && group.people.size < HIRAHR_LABOR_COST_MIN_PEOPLE;

/** Najmniejsza z grup; przy tej samej liczbie osób decyduje identyfikator, żeby wynik był zawsze taki sam. */
function takeSmallest(groups: Map<string, Group>, ids: Iterable<string>): Group | undefined {
  let smallest: string | undefined;
  for (const id of ids) {
    const group = groups.get(id);
    if (!group) continue;
    const best = smallest === undefined ? undefined : groups.get(smallest)!;
    if (!best || group.people.size < best.people.size || (group.people.size === best.people.size && id < smallest!)) {
      smallest = id;
    }
  }
  if (smallest === undefined) return undefined;
  const group = groups.get(smallest)!;
  groups.delete(smallest);
  return group;
}

/**
 * Koszt według jednostek, od najniższych w górę. Jednostka z jedną albo dwiema osobami dołącza najmniejszą pozycję
 * spośród swoich podległych, a gdy takiej nie ma, sama dołącza do nadrzędnej.
 */
function groupByUnit(
  costs: readonly PersonCost[],
  unitOf: ReadonlyMap<string, string | null>,
  tree: readonly CostUnitNode[],
): HirahrLaborCostMonth["units"] {
  const known = new Set(tree.map((unit) => unit.id));
  const children = new Map<string | null, string[]>();
  for (const unit of tree) {
    const parent = unit.parentId !== null && known.has(unit.parentId) ? unit.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), unit.id]);
  }
  const own = new Map<string | null, Group>();
  for (const cost of costs) {
    const unitId = unitOf.get(cost.employeeId) ?? null;
    const key = unitId !== null && known.has(unitId) ? unitId : null;
    const group = own.get(key) ?? emptyGroup();
    addTo(group, {
      amountMinor: cost.amountMinor,
      minutes: cost.minutes,
      people: new Set([cost.employeeId]),
      includesSmaller: false,
    });
    own.set(key, group);
  }

  const rows = new Map<string, Group>();
  const visit = (unitId: string | null): { below: string[]; rest: Group | null } => {
    const group = own.get(unitId) ?? emptyGroup();
    const below: string[] = [];
    for (const child of (children.get(unitId) ?? []).sort()) {
      const result = visit(child);
      below.push(child, ...result.below);
      if (result.rest) merge(group, result.rest);
    }
    while (isTooSmall(group)) {
      const smallest = takeSmallest(rows, below);
      if (!smallest) return { below, rest: group };
      merge(group, smallest);
    }
    if (group.people.size > 0) rows.set(unitId ?? COMPANY, group);
    return { below, rest: null };
  };
  visit(null);

  return [...rows]
    .map(([key, group]) => ({
      unitId: key === COMPANY ? null : key,
      amountMinor: group.amountMinor,
      employeeCount: group.people.size,
      includesSmaller: group.includesSmaller,
    }))
    .sort((a, b) => (a.unitId ?? "").localeCompare(b.unitId ?? ""));
}

// ── Sumy na projekty ────────────────────────────────────────────────────────

/** Koszt według projektów: małe projekty razem, a gdy to nadal za mało osób, razem z następną najmniejszą pozycją. */
function groupByProject(costs: readonly PersonCost[]): HirahrLaborCostMonth["projects"] {
  const projects = new Map<string, Group>();
  const outside = emptyGroup();
  for (const cost of costs) {
    const people = new Set([cost.employeeId]);
    for (const { projectId, minutes, amountMinor } of cost.projects) {
      const group = projects.get(projectId) ?? emptyGroup();
      addTo(group, { amountMinor, minutes, people, includesSmaller: false });
      projects.set(projectId, group);
    }
    if (cost.outside.amountMinor > 0) addTo(outside, { ...cost.outside, people, includesSmaller: false });
  }

  const other = emptyGroup();
  for (const [projectId, group] of [...projects]) {
    if (!isTooSmall(group)) continue;
    merge(other, group);
    projects.delete(projectId);
  }
  const grow = (group: Group) => {
    while (isTooSmall(group)) {
      const smallest = takeSmallest(projects, projects.keys());
      if (!smallest) return;
      merge(group, smallest);
    }
  };
  grow(other);
  if (other.people.size > 0 && (isTooSmall(other) || isTooSmall(outside))) {
    merge(outside, other);
    other.people.clear();
  }
  grow(outside);

  const row = (kind: "PROJECT" | "OTHER_PROJECTS" | "OUTSIDE_PROJECTS", projectId: string | null, group: Group) => ({
    kind,
    projectId,
    amountMinor: group.amountMinor,
    minutes: group.minutes,
    employeeCount: group.people.size,
    includesSmaller: group.includesSmaller,
  });
  return [
    ...[...projects]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([projectId, group]) => row("PROJECT", projectId, group)),
    ...(other.people.size > 0 ? [row("OTHER_PROJECTS", null, other)] : []),
    ...(outside.people.size > 0 ? [row("OUTSIDE_PROJECTS", null, outside)] : []),
  ];
}

// ── Miesiąc firmy ───────────────────────────────────────────────────────────

export type LaborCostTotals = Omit<HirahrLaborCostMonth, "month" | "revision">;

/** Sumy miesiąca do pokazania i przekazania. `null`, gdy koszt mają mniej niż trzy osoby. */
export function laborCostTotals(
  costs: readonly PersonCost[],
  unitOf: ReadonlyMap<string, string | null>,
  tree: readonly CostUnitNode[],
  missingCount: number,
): LaborCostTotals | null {
  if (costs.length < HIRAHR_LABOR_COST_MIN_PEOPLE) return null;
  return {
    currency: "PLN",
    amountMinor: costs.reduce((sum, cost) => sum + cost.amountMinor, 0),
    employeeCount: costs.length,
    missingCount,
    units: groupByUnit(costs, unitOf, tree),
    projects: groupByProject(costs),
  };
}
