/**
 * Zmiany kadrowe z umów HiraHR w Core (K-06, ADR-0106): wyliczenie stanu z umów, zadania w `core_employee_sync`
 * na prawdziwej bazie (RLS), wysyłka przez `updateHrEmployee` z udawanym klientem Core i zmiany z przyszłą datą.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import { uuidv7, withOrganizationSystem } from "@hirahr/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeCoreEmployeeChanges,
  nextContractBoundary,
  runCoreEmployeeSync,
  scheduleCoreEmployeeSync,
  scheduleCoreEmployeeSyncForPosition,
  scheduleFromFte,
  type ContractForSync,
} from "@/server/core-employee-sync";
import { getDb } from "@/server/db";

const contract = (overrides: Partial<ContractForSync>): ContractForSync => ({
  startDate: "2026-01-01",
  endDate: null,
  fteNumerator: 1,
  fteDenominator: 1,
  positionName: "Magazynier",
  ...overrides,
});

describe("stan kadrowy z umów (K-06)", () => {
  it("liczy grafik z etatu: 8 godzin × etat od poniedziałku do piątku", () => {
    expect(scheduleFromFte(3, 4)).toEqual({ "1": 360, "2": 360, "3": 360, "4": 360, "5": 360, "6": 0, "7": 0 });
    expect(scheduleFromFte(null, null)).toBeNull();
    expect(scheduleFromFte(5, 4)).toBeNull();
  });

  it("bieżąca umowa daje ACTIVE, stanowisko i grafik; zakończona bez następnej daje FORMER", () => {
    expect(computeCoreEmployeeChanges([contract({ fteNumerator: 3, fteDenominator: 4 })], "2026-12-03")).toEqual({
      status: "ACTIVE",
      jobTitle: "Magazynier",
      workSchedule: { "1": 360, "2": 360, "3": 360, "4": 360, "5": 360, "6": 0, "7": 0 },
    });
    expect(computeCoreEmployeeChanges([contract({ endDate: "2026-11-30" })], "2026-12-03")).toEqual({
      status: "FORMER",
    });
    // Przerwa między umowami albo umowa dopiero w przyszłości: nic nie zmieniamy
    expect(
      computeCoreEmployeeChanges(
        [contract({ endDate: "2026-11-30" }), contract({ startDate: "2027-01-01" })],
        "2026-12-03",
      ),
    ).toBeNull();
    // Umowa B2B bez etatu: bez grafiku
    expect(computeCoreEmployeeChanges([contract({ fteNumerator: null, fteDenominator: null })], "2026-12-03")).toEqual({
      status: "ACTIVE",
      jobTitle: "Magazynier",
    });
  });

  it("wskazuje najbliższą przyszłą datę zmiany: początek aneksu albo dzień po końcu umowy", () => {
    const contracts = [contract({ endDate: "2026-12-31" }), contract({ startDate: "2027-01-01", fteNumerator: 3 })];
    expect(nextContractBoundary(contracts, "2026-12-03")).toBe("2027-01-01");
    expect(nextContractBoundary([contract({})], "2026-12-03")).toBeNull();
  });
});

describe("zadania synchronizacji na bazie (K-06)", () => {
  const organizationId = uuidv7();
  const employeeId = uuidv7();
  const accountId = uuidv7();
  const updateHrEmployee = vi.fn(async () => ({}) as never);
  const core = { updateHrEmployee } as never;
  const positionId = uuidv7();
  let positionReady = false;

  async function addContract(startDate: string, endDate: string | null, fte: [number, number] | null) {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      if (!positionReady) {
        // Stanowisk się nie usuwa (tylko archiwizuje), więc jedno na cały plik
        await tx.position.create({ data: { id: positionId, organizationId, name: "Starszy magazynier" } });
        positionReady = true;
      }
      await tx.employmentContract.create({
        data: {
          id: uuidv7(),
          organizationId,
          employeeId,
          type: "INDEFINITE",
          startDate: new Date(`${startDate}T00:00:00.000Z`),
          endDate: endDate ? new Date(`${endDate}T00:00:00.000Z`) : null,
          fteNumerator: fte?.[0] ?? null,
          fteDenominator: fte?.[1] ?? null,
          positionId,
          createdByAccountId: accountId,
        },
      });
      await scheduleCoreEmployeeSync(tx, organizationId, employeeId, "2026-12-03");
    });
  }

  async function job() {
    return withOrganizationSystem(getDb(), organizationId, (tx) =>
      tx.coreEmployeeSync.findUnique({ where: { organizationId_employeeId: { organizationId, employeeId } } }),
    );
  }

  beforeEach(async () => {
    updateHrEmployee.mockReset();
    updateHrEmployee.mockImplementation(async () => ({}) as never);
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.coreEmployeeSync.deleteMany({});
      await tx.employmentContract.deleteMany({});
    });
  });

  afterAll(async () => {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.coreEmployeeSync.deleteMany({});
      await tx.employmentContract.deleteMany({});
    });
  });

  it("wysyła stan z bieżącej umowy i przestawia zadanie na dzień wejścia aneksu w życie", async () => {
    await addContract("2026-01-01", "2026-12-31", [1, 1]);
    await addContract("2027-01-01", null, [3, 4]);

    const summary = await runCoreEmployeeSync({ core, organizationId, today: "2026-12-03" });
    expect(summary).toEqual({ synced: 1, failed: 0 });
    expect(updateHrEmployee).toHaveBeenCalledWith({
      path: { organizationId, employeeId },
      body: expect.objectContaining({ status: "ACTIVE", jobTitle: "Starszy magazynier" }),
    });
    expect((await job())?.nextRunOn.toISOString().slice(0, 10)).toBe("2027-01-01");

    // Przed 1 stycznia nic do zrobienia, 1 stycznia aneks: 3/4 etatu
    expect(await runCoreEmployeeSync({ core, organizationId, today: "2026-12-04" })).toEqual({ synced: 0, failed: 0 });
    await runCoreEmployeeSync({ core, organizationId, today: "2027-01-01" });
    expect(updateHrEmployee).toHaveBeenLastCalledWith({
      path: { organizationId, employeeId },
      body: expect.objectContaining({ workSchedule: expect.objectContaining({ "1": 360 }) }),
    });
    // Brak dalszych zmian: zadanie znika
    expect(await job()).toBeNull();
  });

  it("przy błędzie Core zostawia zadanie z licznikiem prób i bez danych osobowych w błędzie", async () => {
    await addContract("2026-01-01", "2026-11-30", [1, 1]);
    updateHrEmployee.mockRejectedValueOnce(Object.assign(new Error("Anna Nowak"), { name: "CoreApiError" }));
    const summary = await runCoreEmployeeSync({ core, organizationId, today: "2026-12-03", warn: () => {} });
    expect(summary).toEqual({ synced: 0, failed: 1 });
    const pending = await job();
    expect(pending?.attempts).toBe(1);
    expect(pending?.lastError).not.toContain("Anna");

    await runCoreEmployeeSync({ core, organizationId, today: "2026-12-03" });
    expect(updateHrEmployee).toHaveBeenLastCalledWith({
      path: { organizationId, employeeId },
      body: { status: "FORMER" },
    });
    expect(await job()).toBeNull();
  });
});

describe("zmiana nazwy stanowiska (K-06)", () => {
  const organizationId = uuidv7();
  const positionId = uuidv7();
  const otherPositionId = uuidv7();
  const accountId = uuidv7();
  const current = uuidv7();
  const withAnnex = uuidv7();
  const ended = uuidv7();
  const future = uuidv7();
  const elsewhere = uuidv7();
  const day = (value: Date) => value.toISOString().slice(0, 10);

  beforeAll(async () => {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.position.create({ data: { id: positionId, organizationId, name: "Magazynier" } });
      await tx.position.create({ data: { id: otherPositionId, organizationId, name: "Kierowca" } });
      const contract = (employeeId: string, position: string, startDate: string, endDate: string | null) =>
        tx.employmentContract.create({
          data: {
            id: uuidv7(),
            organizationId,
            employeeId,
            type: "INDEFINITE",
            startDate: new Date(`${startDate}T00:00:00.000Z`),
            endDate: endDate ? new Date(`${endDate}T00:00:00.000Z`) : null,
            fteNumerator: 1,
            fteDenominator: 1,
            positionId: position,
            createdByAccountId: accountId,
          },
        });
      await contract(current, positionId, "2026-01-01", null);
      await contract(withAnnex, positionId, "2026-01-01", "2026-12-31");
      await contract(withAnnex, positionId, "2027-01-01", null);
      await contract(ended, positionId, "2025-01-01", "2026-11-30");
      await contract(future, positionId, "2027-02-01", null);
      await contract(elsewhere, otherPositionId, "2026-01-01", null);
      // Osoba z aneksem ma już zadanie na 1 stycznia po nieudanych próbach
      await tx.coreEmployeeSync.create({
        data: {
          organizationId,
          employeeId: withAnnex,
          nextRunOn: new Date("2027-01-01T00:00:00.000Z"),
          attempts: 3,
          lastError: "CoreApiError 503",
        },
      });
    });
  });

  afterAll(async () => {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.coreEmployeeSync.deleteMany({});
      await tx.employmentContract.deleteMany({});
    });
  });

  it("planuje od dziś tylko osoby z bieżącą umową na tym stanowisku, także przesuwając zadanie na aneks", async () => {
    const scheduled = await withOrganizationSystem(getDb(), organizationId, (tx) =>
      scheduleCoreEmployeeSyncForPosition(tx, organizationId, positionId, "2026-12-06"),
    );
    expect(scheduled).toBe(2);

    const jobs = await withOrganizationSystem(getDb(), organizationId, (tx) => tx.coreEmployeeSync.findMany({}));
    expect(
      jobs
        .map((job) => ({
          employeeId: job.employeeId,
          nextRunOn: day(job.nextRunOn),
          attempts: job.attempts,
          lastError: job.lastError,
        }))
        .sort((a, b) => a.employeeId.localeCompare(b.employeeId)),
    ).toEqual(
      [current, withAnnex]
        .sort()
        .map((employeeId) => ({ employeeId, nextRunOn: "2026-12-06", attempts: 0, lastError: null })),
    );
  });

  it("stanowisko bez bieżących umów niczego nie planuje", async () => {
    const unused = uuidv7();
    const scheduled = await withOrganizationSystem(getDb(), organizationId, (tx) =>
      scheduleCoreEmployeeSyncForPosition(tx, organizationId, unused, "2026-12-06"),
    );
    expect(scheduled).toBe(0);
  });
});
