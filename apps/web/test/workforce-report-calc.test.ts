/**
 * Testy jednostkowe czystych obliczeń raportu kadrowego (`workforce-report-calc.ts`). Działają bez bazy danych.
 */
import { describe, expect, it } from "vitest";
import {
  calculateWorkforceReport,
  leaveRequestNeedsSplitting,
  reportAsOfDate,
  type WorkforceReportContract,
  type WorkforceReportPerson,
} from "@/server/workforce-report-calc";

const U1 = "019a0000-0000-7000-8000-000000000001";
const U2 = "019a0000-0000-7000-8000-000000000002";

const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;

function contract(
  n: number,
  startDate: string,
  endDate: string | null,
  type: WorkforceReportContract["type"] = "INDEFINITE",
): WorkforceReportContract {
  return { id: id(n), type, startDate, endDate };
}

function person(
  n: number,
  contracts: WorkforceReportContract[],
  overrides: Partial<WorkforceReportPerson> = {},
): WorkforceReportPerson {
  return {
    employeeId: id(1000 + n),
    active: true,
    removedOn: null,
    unitIds: [],
    contracts,
    ...overrides,
  };
}

describe("obliczenia raportu kadrowego", () => {
  it("łączy umowy z przerwą 14 dni jako jedno zatrudnienie i rozdziela przy przerwie 15 dni", () => {
    // 2025-03-31 -> 2025-04-14 to dokładnie 14 dni przerwy (jedno zatrudnienie)
    const merged = calculateWorkforceReport({
      year: 2025,
      today: "2026-06-01",
      unitId: null,
      allowedUnitIds: null,
      people: [
        person(1, [
          contract(1, "2025-01-01", "2025-03-31", "PROBATION"),
          contract(2, "2025-04-14", null, "INDEFINITE"),
        ]),
      ],
      absences: null,
    });
    expect(merged.totals.started).toBe(1);
    expect(merged.totals.ended).toBe(0);
    expect(merged.months[2]).toMatchObject({ month: "2025-03", headcount: 1, started: 0, ended: 0 });
    expect(merged.months[3]).toMatchObject({ month: "2025-04", headcount: 1, started: 0, ended: 0 });
    expect(merged.byContractType).toEqual([{ type: "INDEFINITE", count: 1 }]);

    // 2025-03-31 -> 2025-04-15 to 15 dni przerwy (dwa osobne zatrudnienia)
    const split = calculateWorkforceReport({
      year: 2025,
      today: "2026-06-01",
      unitId: null,
      allowedUnitIds: null,
      people: [
        person(1, [
          contract(1, "2025-01-01", "2025-03-31", "PROBATION"),
          contract(2, "2025-04-15", null, "INDEFINITE"),
        ]),
      ],
      absences: null,
    });
    expect(split.totals.started).toBe(2);
    expect(split.totals.ended).toBe(1);
    expect(split.months[0]).toMatchObject({ month: "2025-01", headcount: 1, started: 1, ended: 0 });
    expect(split.months[2]).toMatchObject({ month: "2025-03", headcount: 1, started: 0, ended: 1 });
    expect(split.months[3]).toMatchObject({ month: "2025-04", headcount: 1, started: 1, ended: 0 });
  });

  it("liczy przerwę wewnątrz zatrudnienia jako zatrudnienie i wybiera najnowszą wcześniejszą umowę", () => {
    const report = calculateWorkforceReport({
      year: 2026,
      today: "2026-04-05",
      unitId: null,
      allowedUnitIds: null,
      people: [
        person(1, [
          contract(1, "2026-01-01", "2026-03-31", "FIXED_TERM"),
          contract(2, "2026-04-10", "2026-12-31", "INDEFINITE"),
        ]),
      ],
      absences: null,
    });
    expect(report.asOf).toBe("2026-04-05");
    expect(report.months[3]).toMatchObject({ month: "2026-04", headcount: 1, started: 0, ended: 0 });
    expect(report.byContractType).toEqual([{ type: "FIXED_TERM", count: 1 }]);
  });

  it("traktuje ostatni dzień miesiąca jako dzień zatrudnienia i kończy stan w następnym miesiącu", () => {
    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-02-01",
      unitId: null,
      allowedUnitIds: null,
      people: [person(1, [contract(1, "2025-01-01", "2025-03-31")])],
      absences: null,
    });
    expect(report.months[2]).toMatchObject({ month: "2025-03", headcount: 1, ended: 1 });
    expect(report.months[3]).toMatchObject({ month: "2025-04", headcount: 0, ended: 0 });
  });

  it("ucina bieżący rok w dniu asOf i nie wlicza przyszłych umów ani zakończeń", () => {
    expect(reportAsOfDate(2026, "2026-05-15")).toBe("2026-05-15");
    expect(reportAsOfDate(2025, "2026-05-15")).toBe("2025-12-31");

    const report = calculateWorkforceReport({
      year: 2026,
      today: "2026-05-15",
      unitId: null,
      allowedUnitIds: null,
      people: [person(1, [contract(1, "2026-01-01", "2026-05-20")]), person(2, [contract(2, "2026-06-01", null)])],
      absences: {
        includeByType: true,
        daysOff: new Set(),
        requests: [
          // 14 maja (czw) i 15 maja (pt) przed asOf; 18 maja (pn) po asOf
          {
            employeeId: id(1001),
            type: "VACATION",
            startDate: "2026-05-14",
            endDate: "2026-05-18",
            workingDays: 3,
            schedule: null,
          },
        ],
      },
    });
    expect(report.months).toHaveLength(5);
    expect(report.months[4]).toMatchObject({ month: "2026-05", headcount: 1, started: 0, ended: 0, absenceDays: 2 });
    expect(report.totals).toMatchObject({
      started: 1,
      ended: 0,
      averageHeadcount: 1,
      turnoverPercent: 0,
      absenceDays: 2,
    });
  });

  it("zaokrągla rotację do jednego miejsca po przecinku i zwraca null przy zerowym średnim stanie", () => {
    const empty = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: null,
      people: [],
      absences: null,
    });
    expect(empty.totals.averageHeadcount).toBe(0);
    expect(empty.totals.turnoverPercent).toBeNull();

    // 1 osoba przez cały rok (headcount=1) + 1 osoba przez 2 miesiące (headcount=1 w sty-lut) -> średnia 14/12 = 1.1666...
    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: null,
      people: [person(1, [contract(1, "2024-01-01", null)]), person(2, [contract(2, "2025-01-01", "2025-02-28")])],
      absences: null,
    });
    // ended = 1, rawAverage = 14/12 -> 1 / (14/12) * 100 = 85.714... -> 85.7
    expect(report.totals.averageHeadcount).toBe(1.2);
    expect(report.totals.turnoverPercent).toBe(85.7);
  });

  it("wybiera najnowszą nakładającą się umowę, liczy dwie jednostki i ogranicza allowedUnitIds", () => {
    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: new Set([U1]),
      people: [
        person(1, [contract(1, "2024-01-01", null, "B2B"), contract(2, "2025-06-01", null, "INDEFINITE")], {
          unitIds: [U1, U2],
        }),
        person(2, [], { active: true, unitIds: [U1] }),
        person(3, [], { active: false, unitIds: [U1] }),
      ],
      absences: null,
    });
    expect(report.byContractType).toEqual([{ type: "INDEFINITE", count: 1 }]);
    expect(report.byUnit).toEqual([{ unitId: U1, count: 1 }]);
    expect(report.withoutContract).toBe(1);
  });

  it("wykorzystuje workingDays w obrębie jednego miesiąca i dzieli wniosek przekraczający dwa miesiące", () => {
    expect(
      leaveRequestNeedsSplitting({ startDate: "2025-03-10", endDate: "2025-03-12" }, "2025-01-01", "2025-12-31"),
    ).toBe(false);
    expect(
      leaveRequestNeedsSplitting({ startDate: "2025-03-31", endDate: "2025-04-02" }, "2025-01-01", "2025-12-31"),
    ).toBe(true);

    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: null,
      people: [person(1, [contract(1, "2025-01-01", null)])],
      absences: {
        includeByType: true,
        daysOff: new Set(["2025-04-01"]),
        requests: [
          // W jednym miesiącu używa zapisanej liczby workingDays (tu celowo 7 dla sprawdzenia)
          {
            employeeId: id(1001),
            type: "VACATION",
            startDate: "2025-02-03",
            endDate: "2025-02-04",
            workingDays: 7,
            schedule: null,
          },
          // Przez dwa miesiące: 2025-03-31 (pn) = 1 dzień, 2025-04-01 (dzień wolny firmy) = 0, 2025-04-02 (śr) = 1
          {
            employeeId: id(1001),
            type: "SICK",
            startDate: "2025-03-31",
            endDate: "2025-04-02",
            workingDays: 3,
            schedule: { 1: 480, 2: 480, 3: 480, 4: 480, 5: 480 },
          },
        ],
      },
    });
    expect(report.months[1]).toMatchObject({
      absenceDays: 7,
      absenceDaysByType: [{ type: "VACATION", days: 7 }],
    });
    expect(report.months[2]).toMatchObject({
      absenceDays: 1,
      absenceDaysByType: [{ type: "SICK", days: 1 }],
    });
    expect(report.months[3]).toMatchObject({
      absenceDays: 1,
      absenceDaysByType: [{ type: "SICK", days: 1 }],
    });
    expect(report.totals.absenceDays).toBe(9);
    expect(report.totals.absenceDaysByType).toEqual([
      { type: "VACATION", days: 7 },
      { type: "SICK", days: 2 },
    ]);
  });

  it("zwraca absenceDaysByType jako null, gdy includeByType jest fałszem", () => {
    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: null,
      people: [],
      absences: {
        includeByType: false,
        daysOff: new Set(),
        requests: [
          {
            employeeId: id(1001),
            type: "SICK",
            startDate: "2025-03-10",
            endDate: "2025-03-11",
            workingDays: 2,
            schedule: null,
          },
        ],
      },
    });
    expect(report.months[2]?.absenceDays).toBe(2);
    expect(report.months[2]?.absenceDaysByType).toBeNull();
    expect(report.totals.absenceDays).toBe(2);
    expect(report.totals.absenceDaysByType).toBeNull();
    expect(JSON.stringify(report)).not.toContain("SICK");
  });

  it("ucina umowę osoby z usuniętymi danymi w dniu usunięcia i ignoruje późniejsze umowy", () => {
    const report = calculateWorkforceReport({
      year: 2025,
      today: "2026-01-10",
      unitId: null,
      allowedUnitIds: null,
      people: [
        person(1, [contract(1, "2024-01-01", null), contract(2, "2025-11-01", null)], {
          active: false,
          removedOn: "2025-06-15",
        }),
      ],
      absences: null,
    });
    expect(report.months[4]).toMatchObject({ month: "2025-05", headcount: 1, ended: 0 });
    expect(report.months[5]).toMatchObject({ month: "2025-06", headcount: 0, ended: 1 });
    expect(report.totals.ended).toBe(1);
    expect(report.byContractType).toEqual([]);
  });
});
