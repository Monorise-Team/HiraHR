/**
 * Testy jednostkowe usuwania danych osoby (K-26, ADR-0120) bez PostgreSQL:
 * liczenie terminu przechowywania, kolejka plików do usunięcia oraz odbiór zdarzeń z atrapą bazy.
 */
import {
  organizationEmployeeAnonymized,
  timotimeTimesheetApproved,
  timotimeTimesheetReopened,
  timotimeTimesheetResourceId,
  timotimeTimesheetTotals,
  uuidv7,
} from "@monorise-team/events";
import type { PrismaClient } from "@hirahr/db";
import { describe, expect, it, vi } from "vitest";
import { createCoreEventConsumer, type EventFeedDb, type EventFeedTx } from "@/server/event-feed";
import { computeRemovalRetentionUntil, deleteRemovedFiles } from "@/server/person-removals";
import { saveApprovedTimesheet, saveReopenedTimesheet } from "@/server/timesheet-events";

describe("computeRemovalRetentionUntil", () => {
  it("zwraca null, gdy nie ma czego przechowywać albo termin już minął", () => {
    expect(computeRemovalRetentionUntil(null, false, "2026-12-22")).toBeNull();
    expect(computeRemovalRetentionUntil(2026, false, "2026-12-22")).toBeNull();
    expect(computeRemovalRetentionUntil(2015, true, "2026-12-22")).toBeNull();
    expect(computeRemovalRetentionUntil(2016, true, "2026-12-31")).toBe("2026-12-31");
    expect(computeRemovalRetentionUntil(2016, true, "2027-01-01")).toBeNull();
  });

  it("liczy 31 grudnia roku R + 10 na podstawie najpóźniejszego roku umowy albo zdarzenia", () => {
    expect(computeRemovalRetentionUntil(2026, true, "2026-12-22")).toBe("2036-12-31");
    expect(computeRemovalRetentionUntil(2024, true, "2026-12-22")).toBe("2034-12-31");
    expect(computeRemovalRetentionUntil(null, true, "2026-12-22")).toBe("2036-12-31");
  });
});

describe("deleteRemovedFiles", () => {
  it("przechodzi wszystkie porcje mimo błędu jednego pliku, zostawia nieusunięty w kolejce i nie loguje kluczy", async () => {
    const orgA = uuidv7();
    const orgB = uuidv7();
    const req1 = uuidv7();
    const req2 = uuidv7();
    const rows = [
      { storageKey: "documents/a/1/1", requestId: req1, organizationId: orgA, createdAt: new Date() },
      { storageKey: "documents/a/1/2", requestId: req1, organizationId: orgA, createdAt: new Date() },
      { storageKey: "documents/a/1/3", requestId: req1, organizationId: orgA, createdAt: new Date() },
      { storageKey: "documents/b/2/4", requestId: req2, organizationId: orgB, createdAt: new Date() },
    ];
    const queue = new Map(rows.map((row) => [row.storageKey, row]));
    const fakeDb = {
      personRemovalFile: {
        findMany: vi.fn(async ({ where, take }: { where?: { storageKey?: { gt?: string } }; take: number }) =>
          [...queue.values()]
            .sort((a, b) => a.storageKey.localeCompare(b.storageKey))
            .filter((row) => (where?.storageKey?.gt ? row.storageKey > where.storageKey.gt : true))
            .slice(0, take),
        ),
        deleteMany: vi.fn(async ({ where }: { where: { storageKey: string } }) => {
          const existed = queue.delete(where.storageKey);
          return { count: existed ? 1 : 0 };
        }),
      },
    } as unknown as PrismaClient;

    const warnings: string[] = [];
    const changedOrgs: string[] = [];
    const deleteFile = vi.fn(async (key: string) => {
      if (key === "documents/a/1/1") throw new Error("Tajny klucz documents/a/1/1 Jan Kowalski");
    });

    await deleteRemovedFiles({
      db: fakeDb,
      batchSize: 2,
      deleteFile,
      onStorageChanged: (orgId) => changedOrgs.push(orgId),
      warn: (message) => warnings.push(message),
    });

    expect([...queue.keys()]).toEqual(["documents/a/1/1"]);
    expect(deleteFile).toHaveBeenCalledTimes(4);
    expect(changedOrgs).toEqual([orgA, orgB]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(req1);
    expect(warnings[0]).not.toContain("documents/a/1/1");
    expect(warnings[0]).not.toContain("Jan");
    expect(warnings[0]).not.toContain("Kowalski");
  });
});

describe("obsługa zdarzeń dla usuniętych osób", () => {
  it("event-feed przekazuje organization.employee.anonymized do transakcji i pomija zdarzenia spoza Core", async () => {
    const organizationId = uuidv7();
    const employeeId = uuidv7();
    const requestId = uuidv7();
    const processed = new Set<string>();
    const executedSql: string[] = [];

    const db: EventFeedDb = {
      async $transaction<R>(fn: (tx: EventFeedTx) => Promise<R>): Promise<R> {
        const tx = {
          processedEvent: {
            async findUnique({ where }: { where: { consumer_eventId: { consumer: string; eventId: string } } }) {
              return processed.has(where.consumer_eventId.eventId) ? {} : null;
            },
            async create({ data }: { data: { consumer: string; eventId: string; processedAt: Date } }) {
              processed.add(data.eventId);
              return data;
            },
          },
          async $executeRaw(query: TemplateStringsArray) {
            executedSql.push(query.join("?"));
            // Symulacja powtórzonego zlecenia: INSERT zwraca 0, więc nie wykonuje dalszych kroków.
            return 0;
          },
          async $queryRaw<T>() {
            return [] as T;
          },
        } as unknown as EventFeedTx;
        return fn(tx);
      },
      eventFeedCursor: {
        async findUnique() {
          return null;
        },
        async upsert() {
          return {};
        },
      },
    };

    const consumer = createCoreEventConsumer(db);
    const foreign = organizationEmployeeAnonymized.create({
      id: uuidv7(),
      source: "other",
      organizationId,
      resourceType: "employee",
      resourceId: employeeId,
      resourceVersion: 1,
      data: { requestId, accountId: null },
    });
    await consumer.handle({ ...foreign, sequence: "1" });
    const personSqlAfterForeign = executedSql.filter((sql) => !sql.includes("pg_advisory_xact_lock_shared"));
    expect(personSqlAfterForeign).toHaveLength(0);

    executedSql.length = 0;
    const valid = organizationEmployeeAnonymized.create({
      id: uuidv7(),
      source: "core",
      organizationId,
      resourceType: "employee",
      resourceId: employeeId,
      resourceVersion: 1,
      data: { requestId, accountId: null },
    });
    await consumer.handle({ ...valid, sequence: "2" });
    // Najpierw blokada współdzielona firmy (skipRemovedCompanies), potem blokada i wpis usunięcia osoby
    expect(executedSql).toHaveLength(3);
    expect(executedSql[0]).toContain("pg_advisory_xact_lock_shared(");
    expect(executedSql[1]).toContain("pg_advisory_xact_lock(");
    expect(executedSql[2]).toContain('INSERT INTO "public"."person_removals"');
  });

  it("timesheet-events pomija po cichu osobę PURGED, a zapisuje miesiąc dla RETAINED", async () => {
    const organizationId = uuidv7();
    const employeeId = uuidv7();
    const days = Array.from({ length: 30 }, (_, index) => {
      const date = `2026-11-${String(index + 1).padStart(2, "0")}`;
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      const dayOff = weekday === 0 || weekday === 6;
      return {
        date,
        workMinutes: dayOff ? 0 : 480,
        normMinutes: dayOff ? 0 : 480,
        overtimeMinutes: 0,
        nightMinutes: 0,
        dayOff,
        absent: false,
      };
    });
    const approvedEvent = timotimeTimesheetApproved.create({
      id: uuidv7(),
      source: "timotime",
      organizationId,
      resourceType: "timesheet",
      resourceId: timotimeTimesheetResourceId(employeeId, "2026-11"),
      resourceVersion: 1,
      data: { employeeId, month: "2026-11", revision: 1, days, totals: timotimeTimesheetTotals(days) },
    });
    const reopenedEvent = timotimeTimesheetReopened.create({
      id: uuidv7(),
      source: "timotime",
      organizationId,
      resourceType: "timesheet",
      resourceId: timotimeTimesheetResourceId(employeeId, "2026-11"),
      resourceVersion: 2,
      data: { employeeId, month: "2026-11", revision: 1 },
    });

    const inserts = (execute: { mock: { calls: unknown[][] } }) =>
      execute.mock.calls.filter(([query]) => (query as string[]).join("?").includes("INSERT INTO")).length;
    const purgedExecute = vi.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 1);
    const purgedTx = {
      $executeRaw: purgedExecute,
      $queryRaw: async <T>() => [{ retainedUntil: null }] as T,
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await saveApprovedTimesheet(purgedTx, approvedEvent);
    await saveReopenedTimesheet(purgedTx, reopenedEvent);
    expect(inserts(purgedExecute)).toBe(0);
    expect(warn).not.toHaveBeenCalled();

    const retainedExecute = vi.fn(async (_query: TemplateStringsArray, ..._values: unknown[]) => 1);
    const retainedTx = {
      $executeRaw: retainedExecute,
      $queryRaw: async <T>() => [{ retainedUntil: new Date("2036-12-31T00:00:00.000Z") }] as T,
    };
    await saveApprovedTimesheet(retainedTx, approvedEvent);
    await saveReopenedTimesheet(retainedTx, reopenedEvent);
    expect(inserts(retainedExecute)).toBe(2);
    warn.mockRestore();
  });
});
