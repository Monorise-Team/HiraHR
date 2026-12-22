/**
 * Testy integracji K-07 (ADR-0123, HiraHR#95): ogłaszanie początku i końca zatrudnienia zdarzeniami
 * `hirahr.employment.starting` oraz `hirahr.employment.ending` przez serwis umów (`createContract`,
 * `updateContract`, `deleteContract`), zadanie w tle `runEmploymentAnnouncements` i wspólny outbox
 * na prawdziwej bazie PostgreSQL z RLS oraz atrapie `createFakeCore`.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import { hirahrEvents } from "@monorise-team/events";
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { uuidv7, withOrganizationSystem, withOutboxWorker, withUser } from "@hirahr/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAbsenceOutboxRunnerForTests } from "@/server/absence-events";
import type { Caller } from "@/server/auth";
import { resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import { invalidateDirectoryCache } from "@/server/core-directory";
import {
  CORE_AUDIT_WRITE_SCOPE,
  CORE_DIRECTORY_READ_SCOPE,
  CORE_EMPLOYEES_SYNC_SCOPE,
  CORE_EVENTS_PUBLISH_SCOPE,
  CORE_EVENTS_READ_SCOPE,
  CORE_NOTIFICATIONS_SEND_SCOPE,
  CORE_PERMISSIONS_READ_SCOPE,
  CORE_PERMISSIONS_REGISTER_SCOPE,
} from "@/server/core-machine";
import { getDb } from "@/server/db";
import { EMPLOYMENT_RESOURCE_TYPE, runEmploymentAnnouncements } from "@/server/employment-events";
import { END_LEAD_DAYS, addCalendarDays } from "@/server/employment-events-helpers";
import { generateKeyEntry } from "@/server/field-encryption";
import { createContract, deleteContract, todayInPoland, updateContract } from "@/server/people-service";
import { invalidatePermissionCache } from "@/server/permissions";
import { createFakeCoreWithUnitsFetch } from "./helpers/fake-core-units";

const FAKE_CORE_URL = "http://core.employment-events.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let ewa: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;
let marek: CreatedEmployeeWithAccount;
let positionId: string;
const organizations: string[] = [];

function callerFor(employee: CreatedEmployeeWithAccount): Caller {
  return {
    organizationId: acme.id,
    accountId: employee.accountId,
    employeeId: employee.employeeId,
    context: {
      accountId: employee.accountId,
      organizationId: acme.id,
      employeeId: employee.employeeId,
      sessionId: "sesja-employment-events-test",
      authzRevision: employee.account.authzRevision,
      methods: [],
      mfa: true,
      clientId: CLIENT_ID,
      scopes: ["openid", "profile", "email", "offline_access"],
      expiresAt: new Date(Date.now() + 5 * 60_000),
    },
    session: null,
    token: null,
  };
}

/** Zamyka zdarzenia tylko firm z tego pliku: inne pliki testów działają równolegle na tej samej bazie. */
async function clearPendingOutboxRows(): Promise<void> {
  await withOutboxWorker(getDb(), (tx) =>
    tx.outboxEvent.updateMany({
      where: { organizationId: { in: organizations }, publishedAt: null, failedAt: null },
      data: { failedAt: new Date(), lastError: "Cleaned up by test harness" },
    }),
  );
}

beforeAll(async () => {
  fakeCore = await createFakeCore({
    issuer: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
    products: [
      {
        key: "hirahr",
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        scopes: [
          CORE_PERMISSIONS_REGISTER_SCOPE,
          CORE_PERMISSIONS_READ_SCOPE,
          CORE_DIRECTORY_READ_SCOPE,
          CORE_EVENTS_READ_SCOPE,
          CORE_EVENTS_PUBLISH_SCOPE,
          CORE_NOTIFICATIONS_SEND_SCOPE,
          CORE_AUDIT_WRITE_SCOPE,
          CORE_EMPLOYEES_SYNC_SCOPE,
        ],
      },
    ],
  });
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  process.env.HIRAHR_APP_URL = "http://hirahr.localhost:3600";
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
  delete process.env.HIRAHR_CORE_JWKS;
});

beforeEach(async () => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();
  resetAbsenceOutboxRunnerForTests();
  await clearPendingOutboxRows();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  organizations.push(acme.id);

  const hrRole = acme.addRole({
    name: "Kadry",
    product: "hirahr",
    permissions: Object.values(HIRAHR_PERMISSIONS.keys),
  }).id;

  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", email: "ewa@acme.test", products: ["hirahr"] });
  anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", email: "anna@acme.test", products: ["hirahr"] });
  marek = acme.addEmployee({
    firstName: "Marek",
    lastName: "Kowalski",
    email: "marek@acme.test",
    products: ["hirahr"],
  });
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });

  positionId = uuidv7();
  await withOrganizationSystem(getDb(), acme.id, (tx) =>
    tx.position.create({ data: { id: positionId, organizationId: acme.id, name: "Specjalistka ds. testów" } }),
  );

  vi.spyOn(globalThis, "fetch").mockImplementation(createFakeCoreWithUnitsFetch(fakeCore));
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
  resetAbsenceOutboxRunnerForTests();
});

afterAll(async () => {
  await clearPendingOutboxRows();
  for (const organizationId of organizations) {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.employmentAnnouncement.deleteMany({});
      await tx.coreEmployeeSync.deleteMany({});
      await tx.employmentContract.deleteMany({});
    });
  }
});

describe("ogłaszanie początku i końca zatrudnienia w bazie (K-07, ADR-0123)", () => {
  it("utworzenie, zmiana daty i usunięcie umowy przez serwis zapisują ogłoszenia i zdarzenia z minimum danych", async () => {
    const ewaCaller = callerFor(ewa);
    const today = todayInPoland();
    const initialStart = addCalendarDays(today, 10);
    const shiftedStart = addCalendarDays(today, 20);

    // 1. Utworzenie przyszłej umowy -> hirahr.employment.starting (v1), bez danych wrażliwych ani stanowiska
    const created = await createContract(ewaCaller, anna.employeeId, {
      type: "INDEFINITE",
      startDate: initialStart,
      fte: "1/1",
      positionId,
      salary: { amount: "9500.00", currency: "PLN", period: "MONTH" },
      notes: "Poufna notatka o umowie",
    });

    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const afterCreate = await withUser(getDb(), actor, (tx) =>
      tx.employmentAnnouncement.findMany({ where: { employeeId: anna.employeeId } }),
    );
    expect(afterCreate).toHaveLength(1);
    const employmentId = afterCreate[0]!.id;
    expect(afterCreate[0]!.contractId).toBe(created.id);
    expect(afterCreate[0]!.announcedStartDate?.toISOString().slice(0, 10)).toBe(initialStart);
    expect(afterCreate[0]!.announcedLastDay).toBeNull();
    expect(afterCreate[0]!.nextCheckOn).toBeNull();

    const employmentEvents = () =>
      fakeCore.publishedEvents().filter((event) => event.resourceType === EMPLOYMENT_RESOURCE_TYPE);

    expect(employmentEvents()).toHaveLength(1);
    expect(employmentEvents()[0]).toMatchObject({
      type: "hirahr.employment.starting",
      version: 1,
      source: "hirahr",
      organizationId: acme.id,
      resourceType: "employment",
      resourceId: employmentId,
      resourceVersion: 1,
      data: { employeeId: anna.employeeId, startDate: initialStart, cancelled: false },
    });
    expect(hirahrEvents.parse(employmentEvents()[0]!)).toMatchObject({ status: "known" });
    expect(Object.keys(employmentEvents()[0]!.data).sort()).toEqual(["cancelled", "employeeId", "startDate"]);

    const serialized = JSON.stringify(employmentEvents()[0]);
    for (const forbidden of [
      "INDEFINITE",
      "Specjalistka",
      "9500",
      "Poufna notatka",
      "Anna",
      "Nowak",
      "anna@acme.test",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    // 2. Zmiana samej notatki nie emituje żadnego zdarzenia
    await updateContract(ewaCaller, created.id, { notes: "Zaktualizowana notatka" });
    expect(employmentEvents()).toHaveLength(1);

    // 3. Zmiana daty rozpoczęcia -> starting z nową datą, tym samym resourceId i wersją 2
    await updateContract(ewaCaller, created.id, { startDate: shiftedStart });
    expect(employmentEvents()).toHaveLength(2);
    expect(employmentEvents()[1]).toMatchObject({
      type: "hirahr.employment.starting",
      resourceId: employmentId,
      resourceVersion: 2,
      data: { employeeId: anna.employeeId, startDate: shiftedStart, cancelled: false },
    });

    // 4. Usunięcie umowy -> starting z cancelled: true, wersją 3, i usunięcie wiersza ogłoszenia
    await deleteContract(ewaCaller, created.id);
    expect(employmentEvents()).toHaveLength(3);
    expect(employmentEvents()[2]).toMatchObject({
      type: "hirahr.employment.starting",
      resourceId: employmentId,
      resourceVersion: 3,
      data: { employeeId: anna.employeeId, startDate: shiftedStart, cancelled: true },
    });

    const afterDelete = await withUser(getDb(), actor, (tx) =>
      tx.employmentAnnouncement.findMany({ where: { employeeId: anna.employeeId } }),
    );
    expect(afterDelete).toEqual([]);

    const outboxRows = await withUser(getDb(), actor, (tx) =>
      tx.outboxEvent.findMany({
        where: { resourceType: EMPLOYMENT_RESOURCE_TYPE, resourceId: employmentId },
        orderBy: { resourceVersion: "asc" },
      }),
    );
    expect(outboxRows.map((row) => row.resourceVersion)).toEqual([1, 2, 3]);
    expect(outboxRows.every((row) => row.publishedAt !== null && row.failedAt === null)).toBe(true);
  });

  it("zadanie w tle ogłasza koniec umowy terminowej dopiero 30 dni przed ostatnim dniem", async () => {
    const ewaCaller = callerFor(ewa);
    const today = todayInPoland();
    const start = addCalendarDays(today, -60);
    const end = addCalendarDays(today, 90);
    const dueDay = addCalendarDays(end, -END_LEAD_DAYS);

    await createContract(ewaCaller, anna.employeeId, {
      type: "FIXED_TERM",
      startDate: start,
      endDate: end,
      fte: "1/1",
      positionId,
    });

    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const [announcement] = await withUser(getDb(), actor, (tx) =>
      tx.employmentAnnouncement.findMany({ where: { employeeId: anna.employeeId } }),
    );
    expect(announcement).toBeDefined();
    expect(announcement!.announcedStartDate).toBeNull();
    expect(announcement!.announcedLastDay).toBeNull();
    expect(announcement!.nextCheckOn?.toISOString().slice(0, 10)).toBe(dueDay);
    expect(fakeCore.publishedEvents().filter((event) => event.resourceType === EMPLOYMENT_RESOURCE_TYPE)).toEqual([]);

    // Dzień przed terminem: nic do zrobienia
    const beforeDue = await runEmploymentAnnouncements({
      organizationId: acme.id,
      today: addCalendarDays(dueDay, -1),
    });
    expect(beforeDue).toEqual({ checked: 0, events: 0, failed: 0 });

    // W dniu terminu (30 dni przed końcem): emituje hirahr.employment.ending i czyści nextCheckOn
    const onDue = await runEmploymentAnnouncements({
      organizationId: acme.id,
      today: dueDay,
    });
    expect(onDue).toEqual({ checked: 1, events: 1, failed: 0 });

    const endingEvents = fakeCore.publishedEvents().filter((event) => event.type === "hirahr.employment.ending");
    expect(endingEvents).toHaveLength(1);
    expect(endingEvents[0]).toMatchObject({
      type: "hirahr.employment.ending",
      resourceType: "employment",
      resourceId: announcement!.id,
      resourceVersion: 1,
      data: { employeeId: anna.employeeId, lastDay: end, cancelled: false },
    });
    expect(Object.keys(endingEvents[0]!.data).sort()).toEqual(["cancelled", "employeeId", "lastDay"]);

    const updated = await withUser(getDb(), actor, (tx) =>
      tx.employmentAnnouncement.findUniqueOrThrow({ where: { id: announcement!.id } }),
    );
    expect(updated.announcedLastDay?.toISOString().slice(0, 10)).toBe(end);
    expect(updated.nextCheckOn).toBeNull();

    // Kolejny dzień nie wysyła duplikatu
    const afterDue = await runEmploymentAnnouncements({
      organizationId: acme.id,
      today: addCalendarDays(dueDay, 1),
    });
    expect(afterDue).toEqual({ checked: 0, events: 0, failed: 0 });
  });

  it("błąd jednej osoby w runEmploymentAnnouncements jest logowany bez danych osobowych i nie zatrzymuje innych", async () => {
    const today = todayInPoland();
    const end = addCalendarDays(today, 20);
    const idAnna = uuidv7();
    const idMarek = uuidv7();
    const annaContractId = uuidv7();
    const marekContractId = uuidv7();

    await withOrganizationSystem(getDb(), acme.id, async (tx) => {
      await tx.employmentContract.create({
        data: {
          id: annaContractId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          type: "FIXED_TERM",
          startDate: new Date(`${addCalendarDays(today, -100)}T00:00:00.000Z`),
          endDate: new Date(`${end}T00:00:00.000Z`),
          fteNumerator: 1,
          fteDenominator: 1,
          createdByAccountId: ewa.accountId,
        },
      });
      await tx.employmentAnnouncement.create({
        data: {
          id: idAnna,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          contractId: annaContractId,
          nextCheckOn: new Date(`${today}T00:00:00.000Z`),
        },
      });
      await tx.employmentContract.create({
        data: {
          id: marekContractId,
          organizationId: acme.id,
          employeeId: marek.employeeId,
          type: "FIXED_TERM",
          startDate: new Date(`${addCalendarDays(today, -100)}T00:00:00.000Z`),
          endDate: new Date(`${end}T00:00:00.000Z`),
          fteNumerator: 1,
          fteDenominator: 1,
          createdByAccountId: ewa.accountId,
        },
      });
      await tx.employmentAnnouncement.create({
        data: {
          id: idMarek,
          organizationId: acme.id,
          employeeId: marek.employeeId,
          contractId: marekContractId,
          nextCheckOn: new Date(`${today}T00:00:00.000Z`),
        },
      });
    });

    // Symulujemy błąd przy przetwarzaniu pierwszej osoby przez chwilową awarię transakcji
    const warnings: string[] = [];
    const realDb = getDb();
    let txCalls = 0;
    const flakyDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return (...args: unknown[]) => {
            txCalls += 1;
            // 1. wywołanie = lista wierszy due; 2. wywołanie = pierwsza osoba (rzuca błąd z danymi osobowymi)
            if (txCalls === 2) {
              return Promise.reject(new Error(`Awaria dla Anna Nowak anna@acme.test ${anna.employeeId}`));
            }
            return Reflect.apply(target.$transaction, target, args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const summary = await runEmploymentAnnouncements({
      db: flakyDb,
      organizationId: acme.id,
      today,
      warn: (message) => warnings.push(message),
      flushOutbox: async () => {},
    });

    expect(summary).toEqual({ checked: 1, events: 1, failed: 1 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("Anna");
    expect(warnings[0]).not.toContain("Nowak");
    expect(warnings[0]).not.toContain("anna@acme.test");
    expect(warnings[0]).not.toContain(anna.employeeId);
  });
});
