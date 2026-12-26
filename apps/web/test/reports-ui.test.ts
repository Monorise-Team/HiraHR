import { describe, expect, it } from "vitest";
import {
  formatAverageHeadcount,
  formatMonthName,
  formatTurnoverPercent,
  formatWithoutContractBanner,
  reportUnitName,
} from "@/app/app/reports-ui";

describe("formatowanie raportów kadrowych", () => {
  it("odmienia liczbę aktywnych osób bez umowy po polsku", () => {
    expect(formatWithoutContractBanner(1)).toBe("1 osoba nie ma umowy w HiraHR, więc nie ma jej w raporcie.");
    expect(formatWithoutContractBanner(2)).toBe("2 osoby nie mają umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(3)).toBe("3 osoby nie mają umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(4)).toBe("4 osoby nie mają umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(5)).toBe("5 osób nie ma umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(12)).toBe("12 osób nie ma umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(21)).toBe("21 osób nie ma umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(22)).toBe("22 osoby nie mają umowy w HiraHR, więc nie ma ich w raporcie.");
    expect(formatWithoutContractBanner(25)).toBe("25 osób nie ma umowy w HiraHR, więc nie ma ich w raporcie.");
  });

  it("formatuje rotację i średni stan z przecinkiem", () => {
    expect(formatTurnoverPercent(null)).toBe("Brak danych");
    expect(formatTurnoverPercent(0)).toBe("0,0%");
    expect(formatTurnoverPercent(12.5)).toBe("12,5%");
    expect(formatAverageHeadcount(10)).toBe("10");
    expect(formatAverageHeadcount(12.5)).toBe("12,5");
  });

  it("nazywa jednostki i miesiące po polsku", () => {
    const names = new Map([["u1", "Magazyn"]]);
    expect(reportUnitName(null, names)).toBe("Bez jednostki");
    expect(reportUnitName("u1", names)).toBe("Magazyn");
    expect(reportUnitName("u2", names)).toBe("Jednostka spoza listy");
    expect(formatMonthName("2026-01")).toBe("styczeń");
    expect(formatMonthName("2026-10")).toBe("październik");
  });
});
