import { describe, expect, it } from "vitest";
import {
  formatMinutes,
  formatMonthKey,
  formatWaitingPeople,
  lastEndedMonth,
  shiftMonthKey,
  summarizeTotals,
} from "@/app/app/timesheet-ui";

describe("pomocniki ekranów czasu pracy", () => {
  it("ostatni zakończony miesiąc liczy według polskiego dnia", () => {
    expect(lastEndedMonth(new Date("2026-12-22T10:00:00Z"))).toBe("2026-11");
    // 31 grudnia 23:30 UTC to w Polsce już 1 stycznia
    expect(lastEndedMonth(new Date("2026-12-31T23:30:00Z"))).toBe("2026-12");
    expect(lastEndedMonth(new Date("2026-12-31T22:30:00Z"))).toBe("2026-11");
  });

  it("przechodzi między miesiącami także przez przełom roku", () => {
    expect(shiftMonthKey("2026-01", -1)).toBe("2025-12");
    expect(shiftMonthKey("2026-12", 1)).toBe("2027-01");
    expect(formatMonthKey("2026-10")).toBe("październik 2026");
  });

  it("opisuje czas i sumy, pomijając zera", () => {
    expect([0, 45, 60, 450, 10_080].map(formatMinutes)).toEqual(["0 h", "45 min", "1 h", "7 h 30 min", "168 h"]);
    const totals = {
      workMinutes: 9_630,
      normMinutes: 10_080,
      overtimeMinutes: 0,
      nightMinutes: 90,
      dayOffWorkMinutes: 0,
      absentDays: 1,
    };
    expect(summarizeTotals(totals)).toBe("160 h 30 min pracy z 168 h normy · w nocy 1 h 30 min · nieobecność 1 dzień");
  });

  it("odmienia liczbę czekających osób", () => {
    expect([1, 3, 5, 12, 22, 25].map(formatWaitingPeople)).toEqual([
      "1 osoba czeka",
      "3 osoby czekają",
      "5 osób czeka",
      "12 osób czeka",
      "22 osoby czekają",
      "25 osób czeka",
    ]);
  });
});
