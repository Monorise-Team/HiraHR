/**
 * K-26 (ADR-0120): usunięcie danych osoby po zdarzeniu z Core, zatrzymanie akt osobowych do końca okresu przechowywania,
 * kolejka plików do usunięcia i potwierdzenie w Core. Prawdziwy PostgreSQL z RLS, atrapa Core i magazyn plików w pamięci.
 * Umowa Jana kończy się 30 listopada 2026.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import { timotimeTimesheetApproved, timotimeTimesheetResourceId, timotimeTimesheetTotals } from "@monorise-team/events";
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { applyPersonRemovalScope, uuidv7, withOrganizationSystem, withUser, type Tx } from "@hirahr/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Caller } from "@/server/auth";
import { getMachineCoreClient, resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import { invalidateDirectoryCache } from "@/server/core-directory";
import {
  CORE_AUDIT_WRITE_SCOPE,
  CORE_DATA_REQUESTS_WRITE_SCOPE,
  CORE_DIRECTORY_READ_SCOPE,
  CORE_EMPLOYEES_SYNC_SCOPE,
  CORE_EVENTS_PUBLISH_SCOPE,
  CORE_EVENTS_READ_SCOPE,
  CORE_NOTIFICATIONS_SEND_SCOPE,
  CORE_PERMISSIONS_READ_SCOPE,
  CORE_PERMISSIONS_REGISTER_SCOPE,
  CORE_USAGE_REPORT_SCOPE,
} from "@/server/core-machine";
import { getDb } from "@/server/db";
import { buildDocumentStorageKey } from "@/server/document-helpers";
import { createCoreEventConsumer } from "@/server/event-feed";
import { encryptField, generateKeyEntry } from "@/server/field-encryption";
import { deleteEmployeeDocument, getDocumentsSummary } from "@/server/documents-service";
import { cancelLeaveRequest, getLeaveBalance, listLeaveRequests } from "@/server/leave-service";
import {
  createContract,
  getPersonCard,
  getSensitiveData,
  listPeople,
  updatePersonProfile,
} from "@/server/people-service";
import { invalidatePermissionCache } from "@/server/permissions";
import { getCompanyTimesheetMonth } from "@/server/timesheet-service";
import {
  assertPersonWritable,
  createHiraHRPersonRemovals,
  createPersonRemovalStore,
  PERSON_REMOVED_MESSAGE,
} from "@/server/person-removals";
import { onlyCompanies } from "./own-companies-db";

const FAKE_CORE_URL = "http://core.person-removals.test";
const CLIENT = { clientId: "hirahr-web", clientSecret: "sekret-klienta-tylko-do-testow" };
const at = (value: string) => new Date(`${value}Z`);

// Poprawne dane testowe (nie należą do prawdziwych osób)
const TEST_PESEL = "90010112318";
const TEST_IBAN = "PL61109010140000071219812874";
const TEST_ID_DOCUMENT = "ABC123456";

interface Person {
  organizationId: string;
  accountId: string;
  employeeId: string;
}

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let ewa: Person;
let anna: Person;
let jan: Person;
let storedFiles: Set<string>;
let storageError: Error | null;
let storageChangedOrgs: string[];

const addPerson = (firstName: string, lastName: string): Person => {
  const { accountId, employeeId } = acme.addEmployee({ firstName, lastName, products: ["hirahr"] });
  return { organizationId: acme.id, accountId, employeeId };
};

const asEwa = () => ({ organizationId: acme.id, accountId: ewa.accountId });

function callerFor(person: Person): Caller {
  return {
    organizationId: person.organizationId,
    accountId: person.accountId,
    employeeId: person.employeeId,
    context: {
      accountId: person.accountId,
      organizationId: person.organizationId,
      employeeId: person.employeeId,
      sessionId: "sesja-person-removals-test",
      authzRevision: 1,
      methods: [],
      mfa: true,
      clientId: CLIENT.clientId,
      scopes: ["openid", "profile", "email", "offline_access"],
      expiresAt: at("2027-01-01T00:00:00"),
    },
    session: null,
    token: null,
  };
}

interface SeededRecords {
  contractId: string;
  docAId: string;
  docAKey: string;
  docOtherId: string;
  docOtherKey: string;
  approvedLeaveId: string;
  pendingLeaveId: string;
}

async function addRecords(person: Person): Promise<SeededRecords> {
  const db = getDb();
  const contractId = uuidv7();
  const docAId = uuidv7();
  const docOtherId = uuidv7();
  const docAKey = buildDocumentStorageKey({
    organizationId: person.organizationId,
    employeeId: person.employeeId,
    documentId: docAId,
  });
  const docOtherKey = buildDocumentStorageKey({
    organizationId: person.organizationId,
    employeeId: person.employeeId,
    documentId: docOtherId,
  });
  const approvedLeaveId = uuidv7();
  const pendingLeaveId = uuidv7();

  await withUser(db, asEwa(), async (tx) => {
    await tx.employeeProfile.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        dateOfBirth: new Date("1990-01-01T00:00:00.000Z"),
        personalEmail: "prywatny@acme.test",
        personalPhone: "+48 600 100 200",
        homeAddress: { street: "Długa 1", postalCode: "00-001", city: "Warszawa" },
        mailingAddress: { street: "Krótka 2", postalCode: "00-002", city: "Kraków" },
        emergencyContact: { name: "Maria Test", phone: "+48 600 000 001" },
        peselEncrypted: encryptField(TEST_PESEL, {
          organizationId: person.organizationId,
          recordId: person.employeeId,
          field: "pesel",
        }),
        bankAccountEncrypted: encryptField(TEST_IBAN, {
          organizationId: person.organizationId,
          recordId: person.employeeId,
          field: "bankAccount",
        }),
        idDocumentEncrypted: encryptField(TEST_ID_DOCUMENT, {
          organizationId: person.organizationId,
          recordId: person.employeeId,
          field: "idDocumentNumber",
        }),
        updatedByAccountId: ewa.accountId,
      },
    });
    await tx.employmentContract.create({
      data: {
        id: contractId,
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        type: "FIXED_TERM",
        startDate: new Date("2026-01-01T00:00:00.000Z"),
        endDate: new Date("2026-11-30T00:00:00.000Z"),
        fteNumerator: 1,
        fteDenominator: 1,
        salaryEncrypted: encryptField(JSON.stringify({ amount: "8000.00", currency: "PLN", period: "MONTH" }), {
          organizationId: person.organizationId,
          recordId: contractId,
          field: "salary",
        }),
        notes: "Poufna notatka przy umowie",
        createdByAccountId: ewa.accountId,
      },
    });
    await tx.employeeDocument.createMany({
      data: [
        {
          id: docAId,
          organizationId: person.organizationId,
          employeeId: person.employeeId,
          category: "A",
          title: "Kwestionariusz osobowy",
          fileName: "kwestionariusz.pdf",
          contentType: "application/pdf",
          sizeBytes: 128,
          sha256: "a".repeat(64),
          storageKey: docAKey,
          encryptionKeyId: "test1",
          visibleToEmployee: true,
          notes: "Notatka akt A",
          uploadedByAccountId: ewa.accountId,
        },
        {
          id: docOtherId,
          organizationId: person.organizationId,
          employeeId: person.employeeId,
          category: "OTHER",
          title: "Dokument dodatkowy",
          fileName: "dodatkowy.pdf",
          contentType: "application/pdf",
          sizeBytes: 64,
          sha256: "b".repeat(64),
          storageKey: docOtherKey,
          encryptionKeyId: "test1",
          visibleToEmployee: false,
          notes: "Notatka dokumentu dodatkowego",
          uploadedByAccountId: ewa.accountId,
        },
      ],
    });
    await tx.leaveEntitlement.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        year: 2026,
        baseDays: 26,
        entitledDays: 26,
        notes: "Notatka do salda",
        updatedByAccountId: ewa.accountId,
      },
    });
    await tx.leaveRequest.createMany({
      data: [
        {
          id: approvedLeaveId,
          organizationId: person.organizationId,
          employeeId: person.employeeId,
          type: "VACATION",
          startDate: new Date("2026-07-06T00:00:00.000Z"),
          endDate: new Date("2026-07-10T00:00:00.000Z"),
          workingDays: 5,
          status: "APPROVED",
          note: "Urlop letni",
          decisionNote: "Zgoda kierownika",
          requestedByAccountId: person.accountId,
          decidedByAccountId: ewa.accountId,
          decidedAt: at("2026-06-20T09:00:00"),
        },
        {
          id: pendingLeaveId,
          organizationId: person.organizationId,
          employeeId: person.employeeId,
          type: "VACATION",
          startDate: new Date("2026-12-28T00:00:00.000Z"),
          endDate: new Date("2026-12-29T00:00:00.000Z"),
          workingDays: 2,
          status: "PENDING",
          note: "Proszę o urlop",
          requestedByAccountId: person.accountId,
        },
      ],
    });
    await tx.sensitiveAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: person.organizationId,
        actorAccountId: ewa.accountId,
        employeeId: person.employeeId,
        action: "READ",
        fields: ["pesel"],
      },
    });
    await tx.documentAccessLog.createMany({
      data: [
        {
          id: uuidv7(),
          organizationId: person.organizationId,
          actorAccountId: ewa.accountId,
          employeeId: person.employeeId,
          documentId: docAId,
          documentTitle: "Kwestionariusz osobowy",
          category: "A",
          action: "UPLOAD",
        },
        {
          id: uuidv7(),
          organizationId: person.organizationId,
          actorAccountId: ewa.accountId,
          employeeId: person.employeeId,
          documentId: docOtherId,
          documentTitle: "Dokument dodatkowy",
          category: "OTHER",
          action: "UPLOAD",
        },
      ],
    });
    await tx.coreEmployeeSync.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        nextRunOn: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    await tx.employmentAnnouncement.create({
      data: {
        id: uuidv7(),
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        contractId,
        announcedStartDate: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    await tx.employeeCostUnit.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        unitId: uuidv7(),
        updatedByAccountId: ewa.accountId,
      },
    });
  });

  await withOrganizationSystem(db, person.organizationId, async (tx) => {
    await tx.employeeProjectMonth.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        month: "2026-11",
        resourceVersion: 1,
        projects: [{ projectId: uuidv7(), minutes: 600 }],
        otherMinutes: 0,
      },
    });
    await tx.employeeTimesheet.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        month: "2026-11",
        state: "APPROVED",
        resourceVersion: 1,
        revision: 1,
        days: [],
        totals: { ...timotimeTimesheetTotals([]) },
        approvedAt: at("2026-12-01T08:00:00"),
      },
    });
  });

  await db.session.create({
    data: {
      id: `sesja-${uuidv7()}`,
      accountId: person.accountId,
      organizationId: person.organizationId,
      expiresAt: at("2027-01-01T00:00:00"),
      data: "zaszyfrowane",
    },
  });

  storedFiles.add(docAKey);
  storedFiles.add(docOtherKey);

  return { contractId, docAId, docAKey, docOtherId, docOtherKey, approvedLeaveId, pendingLeaveId };
}

async function recordsOf(person: Person) {
  const where = { employeeId: person.employeeId };
  const data = await withUser(getDb(), asEwa(), async (tx) => ({
    profiles: await tx.employeeProfile.findMany({
      where,
      select: {
        dateOfBirth: true,
        personalEmail: true,
        personalPhone: true,
        homeAddress: true,
        mailingAddress: true,
        emergencyContact: true,
        peselEncrypted: true,
        bankAccountEncrypted: true,
        idDocumentEncrypted: true,
      },
    }),
    contracts: await tx.employmentContract.findMany({
      where,
      select: { type: true, endDate: true, notes: true, salaryEncrypted: true },
    }),
    documents: await tx.employeeDocument.findMany({
      where,
      select: { category: true, notes: true, storageKey: true },
    }),
    entitlements: await tx.leaveEntitlement.findMany({
      where,
      select: { year: true, entitledDays: true, notes: true },
    }),
    leaves: await tx.leaveRequest.findMany({
      where,
      select: { status: true, note: true, decisionNote: true },
    }),
    timesheets: await tx.employeeTimesheet.count({ where }),
    sensitiveLogs: await tx.sensitiveAccessLog.count({ where }),
    documentLogs: await tx.documentAccessLog.findMany({
      where,
      select: { category: true, action: true },
    }),
    syncJobs: await tx.coreEmployeeSync.count({ where }),
    announcements: await tx.employmentAnnouncement.count({ where }),
    projectMonths: await tx.employeeProjectMonth.count({ where }),
    costUnits: await tx.employeeCostUnit.count({ where }),
  }));
  return {
    ...data,
    sessions: await getDb().session.count({ where: { accountId: person.accountId } }),
  };
}

const NOTHING = {
  profiles: [],
  contracts: [],
  documents: [],
  entitlements: [],
  leaves: [],
  timesheets: 0,
  sensitiveLogs: 0,
  documentLogs: [],
  syncJobs: 0,
  announcements: 0,
  projectMonths: 0,
  costUnits: 0,
  sessions: 0,
};

async function removeInCore(person: Person) {
  const request = fakeCore.anonymizeEmployee(acme.id, person.employeeId);
  const page = await getMachineCoreClient().listProductEvents({ path: { productKey: "hirahr" }, query: {} });
  const event = page.items.find(
    (item) => item.type === "organization.employee.anonymized" && item.resourceId === person.employeeId,
  );
  if (!event) throw new Error("Atrapa Core nie wysłała zdarzenia");
  const consumer = createCoreEventConsumer(getDb());
  await consumer.handle(event);
  return { request, repeat: () => consumer.handle(event) };
}

const removals = (now: string) =>
  createHiraHRPersonRemovals({
    db: onlyCompanies(() => [acme.id]),
    now: () => at(now).getTime(),
    store: {
      deleteFile: async (storageKey) => {
        if (storageError) throw storageError;
        storedFiles.delete(storageKey);
      },
      onStorageChanged: (organizationId) => {
        storageChangedOrgs.push(organizationId);
      },
    },
  });

const asRemoval = (person: Person, work: (tx: Tx) => Promise<unknown>) =>
  getDb().$transaction(async (tx) => {
    await applyPersonRemovalScope(tx, person.organizationId, person.employeeId);
    return work(tx);
  });

beforeAll(async () => {
  fakeCore = await createFakeCore({
    issuer: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
    now: () => at("2026-12-22T10:00:00"),
    products: [
      {
        key: "hirahr",
        ...CLIENT,
        scopes: [
          CORE_PERMISSIONS_REGISTER_SCOPE,
          CORE_PERMISSIONS_READ_SCOPE,
          CORE_DIRECTORY_READ_SCOPE,
          CORE_EVENTS_READ_SCOPE,
          CORE_EVENTS_PUBLISH_SCOPE,
          CORE_NOTIFICATIONS_SEND_SCOPE,
          CORE_AUDIT_WRITE_SCOPE,
          CORE_EMPLOYEES_SYNC_SCOPE,
          CORE_USAGE_REPORT_SCOPE,
          CORE_DATA_REQUESTS_WRITE_SCOPE,
        ],
      },
    ],
  });
});

beforeEach(() => {
  fakeCore.reset();
  fakeCore.resetEvents();
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
  delete process.env.HIRAHR_CORE_JWKS;
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();
  storedFiles = new Set();
  storageError = null;
  storageChangedOrgs = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch);

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  const hrRole = acme.addRole({
    name: "Kadry",
    product: "hirahr",
    permissions: Object.values(HIRAHR_PERMISSIONS.keys),
  }).id;

  ewa = addPerson("Ewa", "Kadrowa");
  anna = addPerson("Anna", "Nowak");
  jan = addPerson("Jan", "Kowalski");
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
});

afterEach(async () => {
  storageError = null;
  const existing = new Set(fakeCore.dataRequests(acme.id).map((entry) => entry.employeeId));
  for (const person of [anna, jan, ewa]) {
    if (!existing.has(person.employeeId)) {
      await removeInCore(person);
    }
  }
  await removals("2050-01-01T10:00:00").runOnce();
  setCoreRetryForTests();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await getDb().$disconnect();
});

describe("Usunięcie danych osoby", () => {
  it("od razu czyści dane prywatne, notatki i dokumenty dodatkowe, a akta A-E trzyma do końca 2036 roku", async () => {
    const janRecords = await addRecords(jan);
    const annaRecords = await addRecords(anna);
    const annaBefore = await recordsOf(anna);

    const { request, repeat } = await removeInCore(jan);
    await repeat();

    const janAfter = await recordsOf(jan);
    expect(janAfter.profiles).toHaveLength(1);
    expect(janAfter.profiles[0]).toMatchObject({
      dateOfBirth: new Date("1990-01-01T00:00:00.000Z"),
      personalEmail: null,
      personalPhone: null,
      homeAddress: { street: "Długa 1", postalCode: "00-001", city: "Warszawa" },
      mailingAddress: null,
      emergencyContact: null,
      bankAccountEncrypted: null,
      idDocumentEncrypted: null,
    });
    expect(janAfter.profiles[0]?.peselEncrypted).not.toBeNull();
    expect(janAfter.contracts).toEqual([
      {
        type: "FIXED_TERM",
        endDate: new Date("2026-11-30T00:00:00.000Z"),
        notes: null,
        salaryEncrypted: expect.any(String),
      },
    ]);
    expect(janAfter.documents).toEqual([{ category: "A", notes: null, storageKey: janRecords.docAKey }]);
    expect(janAfter.entitlements).toEqual([{ year: 2026, entitledDays: 26, notes: null }]);
    expect(janAfter.leaves).toEqual([{ status: "APPROVED", note: null, decisionNote: null }]);
    expect(janAfter.timesheets).toBe(1);
    expect(janAfter.sensitiveLogs).toBe(1);
    expect(janAfter.documentLogs).toEqual([{ category: "A", action: "UPLOAD" }]);
    expect(janAfter.syncJobs).toBe(0);
    expect(janAfter.announcements).toBe(0);
    expect(janAfter.sessions).toBe(0);
    expect(await recordsOf(anna)).toEqual(annaBefore);

    await removals("2026-12-22T10:00:00").runOnce();
    expect(storedFiles.has(janRecords.docOtherKey)).toBe(false);
    expect(storedFiles.has(janRecords.docAKey)).toBe(true);
    expect(storedFiles.has(annaRecords.docAKey)).toBe(true);
    expect(storedFiles.has(annaRecords.docOtherKey)).toBe(true);
    expect(storageChangedOrgs).toEqual([acme.id]);

    const hirahr = () => fakeCore.dataRequests(acme.id).find(({ id }) => id === request.id)?.products[0];
    expect(hirahr()).toMatchObject({ retention: { reason: "EMPLOYEE_FILES", until: "2036-12-31" } });

    // Ostatni dzień przechowywania: akta i plik A jeszcze są. Dzień później znika wszystko.
    await removals("2036-12-31T10:00:00").runOnce();
    expect((await recordsOf(jan)).documents).toHaveLength(1);
    expect(storedFiles.has(janRecords.docAKey)).toBe(true);

    storageChangedOrgs = [];
    await removals("2037-01-01T10:00:00").runOnce();
    expect(await recordsOf(jan)).toEqual(NOTHING);
    expect(storedFiles.has(janRecords.docAKey)).toBe(false);
    expect(storageChangedOrgs).toEqual([acme.id]);
    expect(hirahr()).toMatchObject({ retention: null });
    expect(await recordsOf(anna)).toEqual(annaBefore);
  });

  it("gdy magazyn plików nie działa, Core nie dostaje potwierdzenia aż do usunięcia pliku", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const janRecords = await addRecords(jan);
    storageError = new Error("S3 offline");

    const { request } = await removeInCore(jan);
    await removals("2026-12-22T10:00:00").runOnce();

    const hirahr = () => fakeCore.dataRequests(acme.id).find(({ id }) => id === request.id)?.products[0];
    expect(hirahr()).toMatchObject({ status: "PENDING", retention: null });
    expect(await getDb().personRemovalFile.count({ where: { storageKey: janRecords.docOtherKey } })).toBe(1);
    const warnings = warn.mock.calls.flat().join(" ");
    expect(warnings).not.toContain(janRecords.docOtherKey);
    expect(warnings).not.toContain("Jan");
    expect(warnings).not.toContain("Kowalski");

    storageError = null;
    await removals("2026-12-22T10:01:00").runOnce();

    expect(storedFiles.has(janRecords.docOtherKey)).toBe(false);
    expect(await getDb().personRemovalFile.count({ where: { storageKey: janRecords.docOtherKey } })).toBe(0);
    expect(hirahr()).toMatchObject({
      status: "COMPLETED",
      retention: { reason: "EMPLOYEE_FILES", until: "2036-12-31" },
    });
  });

  it("osoba z samym profilem znika od razu, a spóźniony miesiąc z TimoTime jest pomijany", async () => {
    await withUser(getDb(), asEwa(), (tx) =>
      tx.employeeProfile.create({
        data: {
          organizationId: acme.id,
          employeeId: jan.employeeId,
          personalPhone: "+48 600 111 222",
          updatedByAccountId: ewa.accountId,
        },
      }),
    );
    await getDb().session.create({
      data: {
        id: `sesja-${uuidv7()}`,
        accountId: jan.accountId,
        organizationId: acme.id,
        expiresAt: at("2027-01-01T00:00:00"),
        data: "zaszyfrowane",
      },
    });

    const { request } = await removeInCore(jan);
    expect(await recordsOf(jan)).toEqual(NOTHING);

    await removals("2026-12-22T10:00:00").runOnce();
    expect(fakeCore.dataRequests(acme.id).find(({ id }) => id === request.id)?.products[0]).toMatchObject({
      retention: null,
    });
    const waiting = await createPersonRemovalStore(getDb()).listUnconfirmed();
    expect(waiting.some(({ requestId }) => requestId === request.id)).toBe(false);

    // Spóźniony miesiąc czasu pracy dla całkowicie usuniętej osoby jest pomijany po cichu
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const consumer = createCoreEventConsumer(getDb());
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
    await consumer.handle({
      ...timotimeTimesheetApproved.create({
        id: uuidv7(),
        source: "timotime",
        organizationId: acme.id,
        resourceType: "timesheet",
        resourceId: timotimeTimesheetResourceId(jan.employeeId, "2026-11"),
        resourceVersion: 1,
        data: {
          employeeId: jan.employeeId,
          month: "2026-11",
          revision: 1,
          days,
          totals: timotimeTimesheetTotals(days),
        },
      }),
      sequence: "99",
    });
    expect(await recordsOf(jan)).toEqual(NOTHING);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("Baza i serwisy chronią akta po usunięciu osoby", () => {
  it("bez zlecenia nic nie usuwa, przed terminem blokuje usuwanie i zmiany, a dziennik pobrań przyjmuje wpisy", async () => {
    const janRecords = await addRecords(jan);
    await addRecords(anna);

    // Bez zlecenia ustawienie transakcji nic nie usuwa
    await asRemoval(anna, async (tx) => {
      expect((await tx.employmentContract.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.employeeDocument.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.employeeProfile.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.leaveEntitlement.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.leaveRequest.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.employeeTimesheet.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.sensitiveAccessLog.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
      expect((await tx.documentAccessLog.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
    });

    await removeInCore(jan);

    // Przed terminem przechowywania nie da się usunąć umowy, miesiąca ani wpisu dziennika
    await asRemoval(jan, async (tx) => {
      expect((await tx.employmentContract.deleteMany({ where: { employeeId: jan.employeeId } })).count).toBe(0);
      expect((await tx.employeeTimesheet.deleteMany({ where: { employeeId: jan.employeeId } })).count).toBe(0);
      expect((await tx.sensitiveAccessLog.deleteMany({ where: { employeeId: jan.employeeId } })).count).toBe(0);
      expect((await tx.documentAccessLog.deleteMany({ where: { employeeId: jan.employeeId } })).count).toBe(0);
      expect((await tx.employeeDocument.deleteMany({ where: { employeeId: jan.employeeId } })).count).toBe(0);
      // Zlecenie Jana nie daje prawa do umów innych osób
      expect((await tx.employmentContract.deleteMany({ where: { employeeId: anna.employeeId } })).count).toBe(0);
    });

    // Podczas usuwania można wyłącznie wyczyścić wyznaczone kolumny
    await expect(
      asRemoval(jan, (tx) =>
        tx.employmentContract.updateMany({
          where: { id: janRecords.contractId },
          data: { type: "INDEFINITE" },
        }),
      ),
    ).rejects.toThrow(/wyłącznie wskazane kolumny/);
    await expect(
      asRemoval(jan, (tx) =>
        tx.employmentContract.updateMany({
          where: { id: janRecords.contractId },
          data: { notes: "Nowa treść" },
        }),
      ),
    ).rejects.toThrow(/wyłącznie wskazane kolumny/);

    // W zwykłej transakcji kadr nie da się zmienić, usunąć ani dodać umowy Jana
    await expect(
      withUser(getDb(), asEwa(), (tx) =>
        tx.employmentContract.update({ where: { id: janRecords.contractId }, data: { notes: "Zmiana" } }),
      ),
    ).rejects.toThrow(/Dane tej osoby usunięto/);
    await expect(
      withUser(getDb(), asEwa(), (tx) => tx.employmentContract.delete({ where: { id: janRecords.contractId } })),
    ).rejects.toThrow(/Dane tej osoby usunięto/);
    await expect(
      withUser(getDb(), asEwa(), (tx) =>
        tx.employmentContract.create({
          data: {
            id: uuidv7(),
            organizationId: acme.id,
            employeeId: jan.employeeId,
            type: "INDEFINITE",
            startDate: new Date("2027-01-01T00:00:00.000Z"),
            fteNumerator: 1,
            fteDenominator: 1,
            createdByAccountId: ewa.accountId,
          },
        }),
      ),
    ).rejects.toThrow(/Dane tej osoby usunięto/);

    // Dziennik pobrań dokumentu nadal przyjmuje nowe wpisy
    const downloadEntry = await withUser(getDb(), asEwa(), (tx) =>
      tx.documentAccessLog.create({
        data: {
          id: uuidv7(),
          organizationId: acme.id,
          actorAccountId: ewa.accountId,
          employeeId: jan.employeeId,
          documentId: janRecords.docAId,
          documentTitle: "Kwestionariusz osobowy",
          category: "A",
          action: "DOWNLOAD",
        },
      }),
    );
    expect(downloadEntry.action).toBe("DOWNLOAD");
  });

  it("kadry widzą zatrzymane akta tylko do odczytu, a osoby usuniętej w całości już nie", async () => {
    const ewaCaller = callerFor(ewa);
    const janRecords = await addRecords(jan);
    const people = async (removed?: "true") =>
      (await listPeople(ewaCaller, new URLSearchParams(removed ? { removed } : {}))).items;
    expect((await getPersonCard(ewaCaller, jan.employeeId)).removal).toBeNull();

    await removeInCore(jan);
    await removeInCore(anna);

    const removal = { removedAt: expect.any(String), retainedUntil: "2036-12-31" };
    expect((await people()).map(({ employeeId }) => employeeId)).toEqual([ewa.employeeId]);
    expect(await people("true")).toEqual([
      expect.objectContaining({ employeeId: jan.employeeId, firstName: "Usunięta osoba", removal }),
    ]);

    const card = await getPersonCard(ewaCaller, jan.employeeId);
    expect(card).toMatchObject({
      removal,
      contracts: [{ id: janRecords.contractId }],
      access: { canUpdateProfile: false, canManageContracts: false, canUpdateSensitive: false, canReadSensitive: true },
    });
    expect((await getSensitiveData(ewaCaller, jan.employeeId)).pesel).toBe(TEST_PESEL);
    expect(await getDocumentsSummary(ewaCaller, jan.employeeId)).toMatchObject({
      counts: { A: 1, OTHER: 0 },
      access: { canRead: true, canManage: false, canUpload: false },
    });
    const leaves = await listLeaveRequests(ewaCaller, new URLSearchParams({ employeeId: jan.employeeId }));
    expect(leaves.items).toMatchObject([{ status: "APPROVED", access: { canCancel: false, canDecide: false } }]);
    expect(await getLeaveBalance(ewaCaller, jan.employeeId, new URLSearchParams({ year: "2026" }))).toMatchObject({
      access: { canRequest: false, canManage: false, canEnterSick: false },
    });

    const november = await getCompanyTimesheetMonth(ewaCaller, "2026-11", { now: at("2026-12-22T10:00:00") });
    expect(november.approved.map(({ person }) => person)).toEqual([
      { employeeId: jan.employeeId, firstName: "", lastName: expect.stringMatching(/^Usunięta osoba #\d+$/) },
    ]);

    const refused = { status: 409, code: "CONFLICT", message: PERSON_REMOVED_MESSAGE };
    await expect(
      createContract(ewaCaller, jan.employeeId, { type: "INDEFINITE", startDate: "2027-01-01", fte: "1/1" }),
    ).rejects.toMatchObject(refused);
    await expect(
      updatePersonProfile(ewaCaller, jan.employeeId, { personalPhone: "+48 600 999 999" }),
    ).rejects.toMatchObject(refused);
    await expect(deleteEmployeeDocument(ewaCaller, janRecords.docAId)).rejects.toMatchObject(refused);
    await expect(cancelLeaveRequest(ewaCaller, janRecords.approvedLeaveId)).rejects.toMatchObject(refused);

    // Anna nie miała żadnych akt, więc nie ma czego pokazać
    await expect(getPersonCard(ewaCaller, anna.employeeId)).rejects.toMatchObject({ status: 404 });
    // Osoba bez uprawnień nadal nie dowie się, że te akta istnieją
    const ola = addPerson("Ola", "Zielona");
    await expect(getPersonCard(callerFor(ola), jan.employeeId)).rejects.toMatchObject({ status: 404 });
  });

  it("usuwanie czeka na zapis, który już trwa, i czyści też jego dane", async () => {
    let startRemoval = () => {};
    const saving = new Promise<void>((resolve) => (startRemoval = resolve));
    const write = withUser(getDb(), asEwa(), async (tx) => {
      await assertPersonWritable(tx, acme.id, jan.employeeId);
      startRemoval();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.employmentContract.create({
        data: {
          id: uuidv7(),
          organizationId: acme.id,
          employeeId: jan.employeeId,
          type: "FIXED_TERM",
          startDate: new Date("2026-01-01T00:00:00.000Z"),
          endDate: new Date("2026-11-30T00:00:00.000Z"),
          fteNumerator: 1,
          fteDenominator: 1,
          notes: "Notatka zapisana w chwili usuwania",
          createdByAccountId: ewa.accountId,
        },
      });
    });
    await saving;
    await Promise.all([write, removeInCore(jan)]);
    expect((await recordsOf(jan)).contracts).toMatchObject([{ type: "FIXED_TERM", notes: null }]);
  });
});
