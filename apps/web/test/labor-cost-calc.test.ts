import { hirahrLaborCostMonthPublished, splitHirahrLaborCostMonth } from "@monorise-team/events";
import { describe, expect, it } from "vitest";
import {
  laborCostTotals,
  monthDates,
  personCost,
  splitAmount,
  toMinor,
  type CostContract,
  type CostPersonInput,
  type PersonCost,
  type Surcharges,
} from "../src/server/labor-cost-calc";

const MONTH = "2026-11";
const NO_SURCHARGES: Surcharges = { EMPLOYMENT: null, MANDATE: null, SPECIFIC_TASK: null };
const NO_DAYS_OFF = new Set<string>();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WAREHOUSE = uuid(900);
const SHOP = uuid(901);

function contract(patch: Partial<CostContract> = {}): CostContract {
  return {
    type: "INDEFINITE",
    startDate: "2026-01-01",
    endDate: null,
    salary: { amount: "8000", currency: "PLN", period: "MONTH" },
    ...patch,
  };
}

/** Miesiąc w TimoTime: `minutes` rozłożone po 8 godzin na kolejne dni robocze. */
function timesheet(minutes: number, absent: readonly string[] = []) {
  let left = minutes;
  return monthDates(MONTH).map((date) => {
    const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
    const workMinutes = weekend || absent.includes(date) ? 0 : Math.min(left, 480);
    left -= workMinutes;
    return { date, workMinutes, normMinutes: weekend ? 0 : 480, absent: absent.includes(date) };
  });
}

function person(n: number, patch: Partial<CostPersonInput> = {}): CostPersonInput {
  return {
    employeeId: uuid(n),
    active: true,
    contracts: [contract()],
    timesheet: timesheet(160 * 60),
    schedule: null,
    projects: [],
    otherTaskMinutes: 0,
    ...patch,
  };
}

const result = (input: CostPersonInput, surcharges = NO_SURCHARGES, daysOff: ReadonlySet<string> = NO_DAYS_OFF) =>
  personCost(input, MONTH, surcharges, daysOff);

function cost(input: CostPersonInput, surcharges = NO_SURCHARGES, daysOff: ReadonlySet<string> = NO_DAYS_OFF) {
  const value = result(input, surcharges, daysOff);
  if (value?.kind !== "COST") throw new Error(`Oczekiwano kosztu, a jest ${JSON.stringify(value)}`);
  return value.cost;
}

const monthly = (amount: string) => contract({ salary: { amount, currency: "PLN", period: "MONTH" } });
const hourly = (amount: string, patch: Partial<CostContract> = {}) =>
  contract({ type: "MANDATE", salary: { amount, currency: "PLN", period: "HOUR" }, ...patch });

describe("koszt osoby", () => {
  it("liczy pensję miesięczną w części przypadającej na dni umowy", () => {
    expect(cost(person(1)).amountMinor).toBe(800_000);
    expect(cost(person(1, { contracts: [contract({ startDate: "2026-11-16" })] })).amountMinor).toBe(400_000);
    // Podwyżka w środku miesiąca to dwie umowy jedna po drugiej
    const raise = [contract({ endDate: "2026-11-10" }), { ...monthly("9000"), startDate: "2026-11-11" }];
    expect(cost(person(1, { contracts: raise })).amountMinor).toBe(266_667 + 600_000);
  });

  it("liczy stawkę godzinową tylko z godzin w dniach umowy", () => {
    expect(cost(person(1, { contracts: [hourly("31.50")] })).amountMinor).toBe(504_000);
    const late = hourly("31.50", { startDate: "2026-11-23" });
    // 160 godzin kończy się 27.11, a w tym tygodniu jest 5 dni po 8 godzin
    expect(cost(person(1, { contracts: [late] })).amountMinor).toBe(126_000);
  });

  it("dolicza narzut właściwy dla rodzaju umowy", () => {
    const surcharges: Surcharges = { EMPLOYMENT: 2048, MANDATE: 1000, SPECIFIC_TASK: null };
    expect(cost(person(1), surcharges)).toMatchObject({ amountMinor: 963_840, surchargeMinor: 163_840 });
    expect(cost(person(1, { contracts: [hourly("30")] }), surcharges)).toMatchObject({
      amountMinor: 528_000,
      surchargeMinor: 48_000,
    });
    const task = person(1, { contracts: [contract({ type: "SPECIFIC_TASK" })] });
    expect(cost(task, surcharges)).toMatchObject({ amountMinor: 800_000, surchargeMinor: 0 });
  });

  it("nazywa brak zamiast liczyć część kosztu", () => {
    const missing = (patch: Partial<CostPersonInput>) => result(person(1, patch));
    expect(missing({ contracts: [] })).toEqual({ kind: "MISSING", reason: "NO_CONTRACT" });
    expect(missing({ contracts: [contract({ endDate: "2026-10-31" })] })).toMatchObject({ reason: "NO_CONTRACT" });
    expect(missing({ contracts: [contract({ salary: null })] })).toMatchObject({ reason: "NO_SALARY" });
    expect(
      missing({ contracts: [contract({ salary: { amount: "2000", currency: "EUR", period: "MONTH" } })] }),
    ).toMatchObject({ reason: "FOREIGN_CURRENCY" });
    expect(missing({ contracts: [hourly("30")], timesheet: null })).toMatchObject({ reason: "NO_APPROVED_MONTH" });
    expect(missing({ contracts: [contract(), hourly("30")] })).toMatchObject({ reason: "OVERLAPPING_CONTRACTS" });
  });

  it("nie liczy umowy B2B, osób spoza miesiąca ani zera godzin", () => {
    expect(result(person(1, { contracts: [contract({ type: "B2B", salary: null })] }))).toBeNull();
    expect(result(person(1, { contracts: [contract({ startDate: "2026-12-01" })] }))).toBeNull();
    expect(result(person(1, { active: false, contracts: [] }))).toBeNull();
    expect(result(person(1, { contracts: [hourly("30")], timesheet: timesheet(0) }))).toBeNull();
  });
});

describe("podział kosztu osoby na projekty", () => {
  const projects = [{ projectId: WAREHOUSE, minutes: 80 * 60 }];

  it("dzieli przez czas pracy, a resztę zostawia poza projektami", () => {
    expect(cost(person(1, { projects }))).toMatchObject({
      minutes: 9_600,
      projects: [{ projectId: WAREHOUSE, minutes: 4_800, amountMinor: 400_000 }],
      outside: { minutes: 4_800, amountMinor: 400_000 },
    });
  });

  it("bez zatwierdzonego miesiąca bierze normę bez dni wolnych firmy", () => {
    // Listopad 2026 ma 21 dni od poniedziałku do piątku, a 11.11 jest świętem
    const value = cost(person(1, { projects, timesheet: null }), NO_SURCHARGES, new Set(["2026-11-11"]));
    expect(value.minutes).toBe(20 * 480);
    const partTime = person(1, { timesheet: null, schedule: { 1: 240, 2: 240 } });
    expect(cost(partTime).minutes).toBe(9 * 240);
  });

  it("liczy urlop na pensji miesięcznej jako czas poza projektami", () => {
    const leave = timesheet(80 * 60, monthDates(MONTH).slice(15, 29));
    expect(cost(person(1, { projects, timesheet: leave }))).toMatchObject({
      minutes: 9_600,
      outside: { minutes: 4_800, amountMinor: 400_000 },
    });
  });

  it("dzieli przez czas na zadaniach, gdy jest większy od czasu pracy", () => {
    const value = cost(person(1, { projects, otherTaskMinutes: 120 * 60 }));
    expect(value).toMatchObject({ minutes: 12_000, projects: [{ amountMinor: 320_000 }] });
  });

  it("nie gubi ani grosza", () => {
    expect(splitAmount(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitAmount(5, [0, 0])).toEqual([0, 0]);
    expect(toMinor("8500.5")).toBe(850_050);
  });
});

/** Koszt osoby wprost, do testów samego łączenia w grupy. */
function costs(...people: { n: number; amount: number; project?: string }[]): PersonCost[] {
  return people.map(({ n, amount, project }) => ({
    employeeId: uuid(n),
    amountMinor: amount,
    surchargeMinor: 0,
    contractTypes: ["INDEFINITE"],
    minutes: 60,
    projects: project ? [{ projectId: project, minutes: 60, amountMinor: amount }] : [],
    outside: project ? { minutes: 0, amountMinor: 0 } : { minutes: 60, amountMinor: amount },
  }));
}

describe("sumy dla FynraFinance", () => {
  it("daje sumy z przykładu w ADR-0128", () => {
    const people = [
      person(1, { projects: [{ projectId: WAREHOUSE, minutes: 80 * 60 }] }),
      person(2, { contracts: [monthly("12000")], projects: [{ projectId: WAREHOUSE, minutes: 40 * 60 }] }),
      person(3, { contracts: [monthly("7200")], projects: [{ projectId: WAREHOUSE, minutes: 20 * 60 }] }),
    ];
    const totals = laborCostTotals(
      people.map((input) => cost(input)),
      new Map(),
      [],
      2,
    )!;
    expect(totals).toEqual({
      currency: "PLN",
      amountMinor: 2_720_000,
      employeeCount: 3,
      missingCount: 2,
      units: [{ unitId: null, amountMinor: 2_720_000, employeeCount: 3, includesSmaller: false }],
      projects: [
        {
          kind: "PROJECT",
          projectId: WAREHOUSE,
          amountMinor: 790_000,
          minutes: 140 * 60,
          employeeCount: 3,
          includesSmaller: false,
        },
        {
          kind: "OUTSIDE_PROJECTS",
          projectId: null,
          amountMinor: 1_930_000,
          minutes: 340 * 60,
          employeeCount: 3,
          includesSmaller: false,
        },
      ],
    });
  });

  it("nie daje sum firmie, w której koszt mają dwie osoby", () => {
    expect(laborCostTotals(costs({ n: 1, amount: 5 }, { n: 2, amount: 5 }), new Map(), [], 0)).toBeNull();
  });

  const UNIT = { warehouse: uuid(100), returns: uuid(101), night: uuid(102), office: uuid(103) };
  const TREE = [
    { id: UNIT.warehouse, parentId: null },
    { id: UNIT.returns, parentId: UNIT.warehouse },
    { id: UNIT.night, parentId: UNIT.warehouse },
    { id: UNIT.office, parentId: null },
  ];
  function units(placement: Record<number, string | null>) {
    const entries = Object.entries(placement).map(([n, unit]) => ({ n: Number(n), unit }));
    const totals = laborCostTotals(
      costs(...entries.map(({ n }) => ({ n, amount: n }))),
      new Map(entries.map(({ n, unit }) => [uuid(n), unit])),
      TREE,
      0,
    )!;
    return totals.units.map((row) => [row.unitId, row.amountMinor, row.employeeCount, row.includesSmaller]);
  }

  it("dołącza mały zespół do jednostki nadrzędnej", () => {
    const placement = {
      1: UNIT.returns,
      2: UNIT.returns,
      3: UNIT.warehouse,
      4: UNIT.office,
      5: UNIT.office,
      6: UNIT.office,
    };
    expect(units(placement)).toEqual([
      [UNIT.warehouse, 6, 3, true],
      [UNIT.office, 15, 3, false],
    ]);
  });

  it("dołącza najmniejszy podległy zespół, gdy sama jednostka nadrzędna ma za mało osób", () => {
    const placement = {
      1: UNIT.warehouse,
      ...{ 2: UNIT.returns, 3: UNIT.returns, 4: UNIT.returns },
      ...{ 5: UNIT.night, 6: UNIT.night, 7: UNIT.night, 8: UNIT.night },
    };
    expect(units(placement)).toEqual([
      [UNIT.warehouse, 10, 4, true],
      [UNIT.night, 26, 4, false],
    ]);
  });

  it("nie zostawia przy całej firmie jednej osoby, którą dałoby się wyliczyć", () => {
    const placement = { 1: null, 2: UNIT.office, 3: UNIT.office, 4: UNIT.office, 5: uuid(999) };
    // Osoba 5 ma jednostkę, której nie ma w drzewie, więc też jest przy całej firmie
    expect(units(placement)).toEqual([[null, 15, 5, true]]);
  });

  function projects(...people: { n: number; amount: number; project?: string }[]) {
    return laborCostTotals(costs(...people), new Map(), [], 0)!.projects.map((row) => [
      row.projectId ?? row.kind,
      row.amountMinor,
      row.employeeCount,
      row.includesSmaller,
    ]);
  }
  const three = (from: number, project?: string) =>
    [0, 1, 2].map((offset) => ({ n: from + offset, amount: from + offset, ...(project ? { project } : {}) }));

  it("łączy małe projekty w „Inne projekty”", () => {
    const small = [
      { n: 10, amount: 10, project: SHOP },
      { n: 11, amount: 11, project: SHOP },
      { n: 12, amount: 12, project: uuid(902) },
    ];
    expect(projects(...three(1, WAREHOUSE), ...small, ...three(20))).toEqual([
      [WAREHOUSE, 6, 3, false],
      ["OTHER_PROJECTS", 33, 3, true],
      ["OUTSIDE_PROJECTS", 63, 3, false],
    ]);
  });

  it("dobiera następny projekt, gdy małe projekty razem to nadal za mało osób", () => {
    const small = { n: 10, amount: 10, project: SHOP };
    expect(projects(...three(1, WAREHOUSE), small, ...three(20))).toEqual([
      ["OTHER_PROJECTS", 16, 4, true],
      ["OUTSIDE_PROJECTS", 63, 3, false],
    ]);
    expect(projects(small, ...three(20))).toEqual([["OUTSIDE_PROJECTS", 73, 4, true]]);
    expect(projects(...three(1, WAREHOUSE), { n: 20, amount: 20 })).toEqual([["OUTSIDE_PROJECTS", 26, 4, true]]);
  });

  it("przy losowych firmach zgadza się co do grosza i nigdy nie schodzi poniżej trzech osób", () => {
    let seed = 7;
    const random = (max: number) => (seed = (seed * 48_271) % 2_147_483_647) % max;
    for (let round = 0; round < 300; round++) {
      const tree = Array.from({ length: random(8) }, (_, index) => ({
        id: uuid(100 + index),
        parentId: index === 0 || random(4) === 0 ? null : uuid(100 + random(index)),
      }));
      const people = Array.from({ length: 3 + random(14) }, (_, index) =>
        cost(
          person(index, {
            contracts: [monthly(`${1 + random(20_000)}.${10 + random(90)}`)],
            projects: Array.from({ length: random(4) }, (_, project) => ({
              projectId: uuid(900 + project * (1 + random(2))),
              minutes: 1 + random(4_000),
            })).filter((row, at, all) => all.findIndex((other) => other.projectId === row.projectId) === at),
          }),
        ),
      );
      const unitOf = new Map(people.map((row) => [row.employeeId, random(5) === 0 ? null : uuid(100 + random(9))]));
      const totals = laborCostTotals(people, unitOf, tree, 0)!;
      // Rozbicie na części sprawdza sumy, powtórzenia i próg trzech osób tym samym schematem, którym idzie zdarzenie
      const parts = splitHirahrLaborCostMonth({ month: MONTH, revision: 1, ...totals });
      expect(hirahrLaborCostMonthPublished.type).toBe("hirahr.labor_cost.month_published");
      expect(parts).toHaveLength(1);
      expect(totals.projects.reduce((sum, row) => sum + row.minutes, 0)).toBe(
        people.reduce((sum, row) => sum + row.minutes, 0),
      );
    }
  });
});
