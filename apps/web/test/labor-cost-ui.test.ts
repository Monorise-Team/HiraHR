import { describe, expect, it } from "vitest";
import {
  formatMinor,
  formatMissingCount,
  formatPeopleCount,
  laborCostProjectName,
  laborCostUnitName,
  percentFromField,
  percentToField,
} from "@/app/app/labor-cost-ui";

describe("pomocniki ekranu kosztów pracy", () => {
  it("odmienia liczbę osób i braków", () => {
    expect([1, 3, 5, 12, 22].map(formatPeopleCount)).toEqual(["1 osoba", "3 osoby", "5 osób", "12 osób", "22 osoby"]);
    expect([0, 1, 2, 5].map(formatMissingCount)).toEqual([
      null,
      "Bez 1 osoby, brakuje danych",
      "Bez 2 osób, brakuje danych",
      "Bez 5 osób, brakuje danych",
    ]);
  });

  it("pokazuje kwoty z groszy i nazwy pozycji zbiorczych", () => {
    expect(formatMinor(790_000).replace(/\s/g, " ")).toBe("7900,00 zł");
    expect(laborCostUnitName({ unitId: null, name: null })).toBe("Cała firma, bez jednostki");
    expect(laborCostProjectName({ kind: "PROJECT", name: null })).toBe("Nieznany projekt");
    expect(laborCostProjectName({ kind: "OTHER_PROJECTS", name: null })).toBe("Inne projekty");
    expect(laborCostProjectName({ kind: "OUTSIDE_PROJECTS", name: null })).toBe("Poza projektami");
  });

  it("zamienia procent z przecinkiem na zapis API i z powrotem", () => {
    expect([" 20,48 % ", "20.5", "", "  "].map(percentFromField)).toEqual(["20.48", "20.5", null, null]);
    expect(["20.48", "0", null].map(percentToField)).toEqual(["20,48", "0", ""]);
  });
});
