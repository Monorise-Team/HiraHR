/**
 * K-26 (ADR-0120): usunięcie danych firmy z HiraHR po końcu umowy. Prawdziwy PostgreSQL z RLS i atrapa Core.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import {
  timotimeTimesheetApproved,
  timotimeTimesheetResourceId,
  timotimeTimesheetTotals,
  uuidv7,
} from "@monorise-team/events";
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import {
  applyPersonRemovalScope,
  isCompanyRemoved,
  markCompanyRemoved,
  Prisma,
  withCompanyRemoval,
  withOrganizationSystem,
  withOutboxWorker,
  withUser,
  type Tx,
} from "@hirahr/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getMachineCoreClient, resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import { CORE_DATA_REQUESTS_WRITE_SCOPE, CORE_MACHINE_SCOPES } from "@/server/core-machine";
import { createHiraHRDataDeletions, DELETED_MODELS, deleteCompanyData, KEPT_MODELS } from "@/server/data-deletions";
import { getDb } from "@/server/db";
import { buildDocumentStorageKey, buildOrganizationDocumentsPrefix, computeSha256Hex } from "@/server/document-helpers";
import { createCoreEventConsumer } from "@/server/event-feed";
import { encryptField, generateKeyEntry } from "@/server/field-encryption";

const FAKE_CORE_URL = "http://core.data-deletions.test";
const CLIENT = { clientId: "hirahr-web", clientSecret: "sekret-klienta-tylko-do-testow" };
const at = (value: string) => new Date(`${value}Z`);

const TEST_PESEL = "90010112318";
const TEST_IBAN = "PL61109010140000071219812874";
const TEST_ID_DOCUMENT = "ABC123456";
const SAMPLE_PDF = Buffer.from("%PDF-1.4\nAkta osobowe\n%%EOF", "utf8");

const RLS_TABLES = [
  "positions",
  "employee_profiles",
  "employment_contracts",
  "sensitive_access_log",
  "leave_entitlements",
  "leave_requests",
  "employee_documents",
  "document_access_log",
  "outbox_events",
  "core_employee_sync",
  "employment_announcements",
  "employee_timesheets",
  "labor_cost_settings",
  "employee_cost_units",
  "kivotasks_projects",
  "employee_project_months",
  "labor_cost_publications",
] as const;

interface Person {
  organizationId: string;
  accountId: string;
  employeeId: string;
}

interface CompanySeed {
  active: Person;
  removed: Person;
  positionId: string;
  removedContractId: string;
  removedDocId: string;
  activeDocKey: string;
  removedDocKey: string;
  orphanKey: string;
}

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let beta: FakeOrganizationBuilder;
let acmeSeed: CompanySeed;
let betaSeed: CompanySeed;
let storedFiles: Set<string>;
let deletedPrefixes: string[];

const addPerson = (organization: FakeOrganizationBuilder, firstName: string, lastName: string): Person => {
  const { accountId, employeeId } = organization.addEmployee({ firstName, lastName, products: ["hirahr"] });
  return { organizationId: organization.id, accountId, employeeId };
};

/** Dni listopada 2026 (30 dni). */
const makeTimesheetDays = () =>
  Array.from({ length: 30 }, (_, index) => {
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

const deleteStoredPrefix = async (prefix: string) => {
  deletedPrefixes.push(prefix);
  for (const key of [...storedFiles]) {
    if (key.startsWith(prefix)) storedFiles.delete(key);
  }
};

/** Po jednym wierszu w każdej tabeli z danymi firmy (w tym zatrzymane akta osoby usuniętej w Core). */
async function seedCompany(organization: FakeOrganizationBuilder): Promise<CompanySeed> {
  const db = getDb();
  const active = addPerson(organization, "Anna", "Nowak");
  const removed = addPerson(organization, "Jan", "Kowalski");
  const organizationId = organization.id;
  const positionId = uuidv7();
  const removedContractId = uuidv7();
  const activeDocId = uuidv7();
  const removedDocId = uuidv7();
  const activeDocKey = buildDocumentStorageKey({
    organizationId,
    employeeId: active.employeeId,
    documentId: activeDocId,
  });
  const removedDocKey = buildDocumentStorageKey({
    organizationId,
    employeeId: removed.employeeId,
    documentId: removedDocId,
  });
  const orphanKey = `${buildOrganizationDocumentsPrefix(organizationId)}orphan/${uuidv7()}`;
  const requestId = uuidv7();
  const days = makeTimesheetDays();

  await withUser(db, active, async (tx) => {
    await tx.position.create({
      data: { id: positionId, organizationId, name: `Księgowa ${positionId.slice(-6)}`, description: "Opis" },
    });
    for (const person of [active, removed]) {
      await tx.employeeProfile.create({
        data: {
          organizationId,
          employeeId: person.employeeId,
          dateOfBirth: at("1990-01-01T00:00:00"),
          personalEmail: "osoba@firma.test",
          personalPhone: "+48 600 100 200",
          peselEncrypted: encryptField(TEST_PESEL, {
            organizationId,
            recordId: person.employeeId,
            field: "pesel",
          }),
          bankAccountEncrypted: encryptField(TEST_IBAN, {
            organizationId,
            recordId: person.employeeId,
            field: "bankAccount",
          }),
          idDocumentEncrypted: encryptField(TEST_ID_DOCUMENT, {
            organizationId,
            recordId: person.employeeId,
            field: "idDocumentNumber",
          }),
          updatedByAccountId: active.accountId,
        },
      });
    }
    await tx.employmentContract.create({
      data: {
        id: removedContractId,
        organizationId,
        employeeId: removed.employeeId,
        type: "FIXED_TERM",
        startDate: at("2026-01-01T00:00:00"),
        endDate: at("2026-11-30T00:00:00"),
        fteNumerator: 1,
        fteDenominator: 1,
        positionId,
        salaryEncrypted: encryptField(JSON.stringify({ amount: "9000.00", currency: "PLN", period: "MONTH" }), {
          organizationId,
          recordId: removedContractId,
          field: "salary",
        }),
        createdByAccountId: active.accountId,
      },
    });
    await tx.leaveEntitlement.create({
      data: {
        organizationId,
        employeeId: removed.employeeId,
        year: 2026,
        baseDays: 26,
        entitledDays: 26,
        carriedOverDays: 0,
        updatedByAccountId: active.accountId,
      },
    });
    await tx.leaveRequest.create({
      data: {
        id: uuidv7(),
        organizationId,
        employeeId: removed.employeeId,
        type: "VACATION",
        startDate: at("2026-07-06T00:00:00"),
        endDate: at("2026-07-10T00:00:00"),
        workingDays: 5,
        status: "APPROVED",
        requestedByAccountId: removed.accountId,
        decidedByAccountId: active.accountId,
        decidedAt: at("2026-06-20T09:00:00"),
      },
    });
    await tx.documentOrganization.createMany({
      data: [{ organizationId }],
      skipDuplicates: true,
    });
    await tx.employeeDocument.createMany({
      data: [
        {
          id: activeDocId,
          organizationId,
          employeeId: active.employeeId,
          category: "B",
          title: "Umowa Anny",
          fileName: "umowa-anny.pdf",
          contentType: "application/pdf",
          sizeBytes: SAMPLE_PDF.byteLength,
          sha256: computeSha256Hex(SAMPLE_PDF),
          storageKey: activeDocKey,
          encryptionKeyId: "test1",
          visibleToEmployee: true,
          uploadedByAccountId: active.accountId,
        },
        {
          id: removedDocId,
          organizationId,
          employeeId: removed.employeeId,
          category: "A",
          title: "Kwestionariusz Jana",
          fileName: "kwestionariusz.pdf",
          contentType: "application/pdf",
          sizeBytes: SAMPLE_PDF.byteLength,
          sha256: computeSha256Hex(SAMPLE_PDF),
          storageKey: removedDocKey,
          encryptionKeyId: "test1",
          visibleToEmployee: true,
          uploadedByAccountId: active.accountId,
        },
      ],
    });
    await tx.sensitiveAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId,
        actorAccountId: active.accountId,
        employeeId: removed.employeeId,
        action: "READ",
        fields: ["pesel"],
      },
    });
    await tx.documentAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId,
        actorAccountId: active.accountId,
        employeeId: removed.employeeId,
        documentId: removedDocId,
        documentTitle: "Kwestionariusz Jana",
        category: "A",
        action: "UPLOAD",
      },
    });
    await tx.outboxEvent.create({
      data: {
        id: uuidv7(),
        organizationId,
        type: "hirahr.absence.approved",
        version: 1,
        resourceType: "absence",
        resourceId: uuidv7(),
        resourceVersion: 1,
        payload: {},
        occurredAt: at("2026-12-01T08:00:00"),
        // Wysłane, żeby nie podjęły go testy skrzynki nadawczej
        publishedAt: at("2026-12-01T08:00:01"),
      },
    });
    await tx.coreEmployeeSync.create({
      data: { organizationId, employeeId: active.employeeId, nextRunOn: at("2099-01-01T00:00:00") },
    });
    await tx.employmentAnnouncement.create({
      data: {
        id: uuidv7(),
        organizationId,
        employeeId: active.employeeId,
        contractId: removedContractId,
        nextCheckOn: null,
      },
    });
    const updatedByAccountId = active.accountId;
    await tx.laborCostSettings.create({ data: { organizationId, employmentSurchargeBp: 2048, updatedByAccountId } });
    await tx.employeeCostUnit.create({
      data: { organizationId, employeeId: active.employeeId, unitId: uuidv7(), updatedByAccountId },
    });
    await tx.laborCostPublication.create({
      data: {
        organizationId,
        month: "2026-11",
        revision: 1,
        fingerprint: "a".repeat(64),
        employeeCount: 3,
        missingCount: 0,
        publishedAt: at("2026-12-02T08:00:00"),
        publishedByAccountId: active.accountId,
      },
    });
  });

  await withOrganizationSystem(db, organizationId, async (tx) => {
    const projectId = uuidv7();
    await tx.kivotasksProject.create({ data: { organizationId, projectId, name: "Portal", resourceVersion: 1 } });
    await tx.employeeProjectMonth.create({
      data: {
        organizationId,
        employeeId: active.employeeId,
        month: "2026-11",
        resourceVersion: 1,
        projects: [{ projectId, minutes: 600 }],
        otherMinutes: 0,
      },
    });
    await tx.employeeTimesheet.create({
      data: {
        organizationId,
        employeeId: removed.employeeId,
        month: "2026-11",
        state: "APPROVED",
        resourceVersion: 1,
        revision: 1,
        days,
        totals: { ...timotimeTimesheetTotals(days) },
        approvedAt: at("2026-12-01T08:00:00"),
      },
    });
  });

  await db.session.create({
    data: {
      id: uuidv7(),
      accountId: active.accountId,
      organizationId,
      expiresAt: at("2027-01-01T00:00:00"),
      data: "zaszyfrowane",
    },
  });
  await db.personRemoval.create({
    data: {
      requestId,
      organizationId,
      employeeId: removed.employeeId,
      retainedUntil: at("2036-12-31T00:00:00"),
      // Potwierdzone, żeby pętle innych testów go nie ruszały
      confirmedAt: at("2026-12-22T10:00:00"),
    },
  });
  await db.personRemovalFile.create({
    data: {
      storageKey: `${buildOrganizationDocumentsPrefix(organizationId)}${removed.employeeId}/${uuidv7()}`,
      requestId,
      organizationId,
    },
  });

  storedFiles.add(activeDocKey);
  storedFiles.add(removedDocKey);
  storedFiles.add(orphanKey);

  return {
    active,
    removed,
    positionId,
    removedContractId,
    removedDocId,
    activeDocKey,
    removedDocKey,
    orphanKey,
  };
}

/** Liczba wierszy firmy w każdej tabeli bazy z kolumną `organization_id`, widziana w trybie podanym w `run`. */
async function countRows(
  organizationId: string,
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>,
): Promise<Record<string, number>> {
  const tables = await getDb().$queryRaw<{ schema: string; name: string }[]>`
    SELECT c.table_schema AS "schema", c.table_name AS "name"
    FROM information_schema.columns c
    WHERE c.column_name = 'organization_id' AND c.table_schema IN ('public', 'auth')
    ORDER BY c.table_name`;
  return run(async (tx) => {
    const counts: Record<string, number> = {};
    for (const { schema, name } of tables) {
      const [row] = await tx.$queryRawUnsafe<{ count: number }[]>(
        `SELECT count(*)::int AS "count" FROM "${schema}"."${name}" WHERE "organization_id" = $1::uuid`,
        organizationId,
      );
      counts[name] = row!.count;
    }
    return counts;
  });
}

const removedCompanyRows = (organizationId: string) =>
  countRows(organizationId, (fn) => withCompanyRemoval(getDb(), organizationId, fn));

/**
 * Wiersze firmy Beta widziane w zwykłych kontekstach aplikacji, bez kolejki plików: opróżniają ją pętle z innych
 * testów, wspólne dla wszystkich firm.
 */
async function betaRows() {
  const db = getDb();
  const orgId = beta.id;
  const domain = await withUser(db, betaSeed.active, async (tx) => ({
    positions: await tx.position.count(),
    profiles: await tx.employeeProfile.count(),
    contracts: await tx.employmentContract.count(),
    sensitiveLogs: await tx.sensitiveAccessLog.count(),
    entitlements: await tx.leaveEntitlement.count(),
    leaveRequests: await tx.leaveRequest.count(),
    documents: await tx.employeeDocument.count(),
    documentLogs: await tx.documentAccessLog.count(),
    timesheets: await tx.employeeTimesheet.count(),
    syncs: await tx.coreEmployeeSync.count(),
    announcements: await tx.employmentAnnouncement.count(),
    laborCostSettings: await tx.laborCostSettings.count(),
    costUnits: await tx.employeeCostUnit.count(),
    projects: await tx.kivotasksProject.count(),
    projectMonths: await tx.employeeProjectMonth.count(),
    laborCostPublications: await tx.laborCostPublication.count(),
  }));
  return {
    ...domain,
    outbox: await withOutboxWorker(db, (tx) => tx.outboxEvent.count({ where: { organizationId: orgId } })),
    docOrgs: await db.documentOrganization.count({ where: { organizationId: orgId } }),
    sessions: await db.session.count({ where: { organizationId: orgId } }),
    removals: await db.personRemoval.count({ where: { organizationId: orgId } }),
  };
}

describe("usunięcie danych firmy", () => {
  beforeAll(async () => {
    setCoreRetryForTests(false);
    fakeCore = await createFakeCore({
      issuer: FAKE_CORE_URL,
      coreApiUrl: FAKE_CORE_URL,
      products: [
        { key: "hirahr", ...CLIENT, scopes: [...CORE_MACHINE_SCOPES.split(" "), CORE_DATA_REQUESTS_WRITE_SCOPE] },
      ],
    });
  });

  beforeEach(async () => {
    fakeCore.reset();
    fakeCore.resetEvents();
    vi.stubEnv("CORE_AUTH_URL", FAKE_CORE_URL);
    vi.stubEnv("CORE_API_URL", FAKE_CORE_URL);
    vi.stubEnv("HIRAHR_FIELD_ENCRYPTION_KEYS", generateKeyEntry("test1"));
    vi.stubGlobal("fetch", fakeCore.fetch);
    resetMachineCoreTokenCache();
    storedFiles = new Set();
    deletedPrefixes = [];
    acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
    acme.grantEntitlement("hirahr");
    beta = fakeCore.organization({ name: "Beta", domain: "beta.test" });
    beta.grantEntitlement("hirahr");
    acmeSeed = await seedCompany(acme);
    betaSeed = await seedCompany(beta);
  });

  afterEach(async () => {
    for (const { id } of [acme, beta]) {
      await deleteCompanyData(getDb(), { organizationId: id, requestId: uuidv7() }, undefined, {
        deleteFiles: async () => {},
      });
    }
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    setCoreRetryForTests();
    await getDb().$disconnect();
  });

  it("usuwa wszystkie wiersze i pliki firmy (także zatrzymane akta) i potwierdza w Core, a inną firmę zostawia", async () => {
    const before = await betaRows();
    expect(Object.values(before).every((count) => count > 0)).toBe(true);
    const { id } = fakeCore.requestDataDeletion(acme.id);

    await createHiraHRDataDeletions({ deleteFiles: deleteStoredPrefix }).runOnce();

    const allCounts = await removedCompanyRows(acme.id);
    const { company_removals: markers, ...rows } = allCounts;
    expect(markers).toBe(1);
    expect(Object.keys(rows)).toHaveLength(DELETED_MODELS.length);
    expect(rows).toEqual(Object.fromEntries(Object.keys(rows).map((name) => [name, 0])));
    expect(deletedPrefixes).toEqual([buildOrganizationDocumentsPrefix(acme.id)]);
    expect(storedFiles.has(acmeSeed.activeDocKey)).toBe(false);
    expect(storedFiles.has(acmeSeed.removedDocKey)).toBe(false);
    expect(storedFiles.has(acmeSeed.orphanKey)).toBe(false);
    expect(storedFiles.has(betaSeed.activeDocKey)).toBe(true);
    expect(storedFiles.has(betaSeed.removedDocKey)).toBe(true);
    expect(storedFiles.has(betaSeed.orphanKey)).toBe(true);
    expect(fakeCore.dataRequests(acme.id)).toMatchObject([
      { id, products: [{ product: "hirahr", status: "COMPLETED", retention: null }] },
    ]);
    expect(await betaRows()).toEqual(before);
  });

  it("powtórzone zlecenie kończy się powodzeniem, a spóźnione zdarzenia niczego nie odtwarzają", async () => {
    await deleteCompanyData(getDb(), { organizationId: acme.id, requestId: uuidv7() }, undefined, {
      deleteFiles: deleteStoredPrefix,
    });
    await deleteCompanyData(getDb(), { organizationId: acme.id, requestId: uuidv7() }, undefined, {
      deleteFiles: deleteStoredPrefix,
    });

    const consumer = createCoreEventConsumer(getDb());
    const days = makeTimesheetDays();
    const lateTimesheet = timotimeTimesheetApproved.create({
      organizationId: acme.id,
      source: "timotime",
      resourceType: "timesheet",
      resourceId: timotimeTimesheetResourceId(acmeSeed.active.employeeId, "2026-11"),
      resourceVersion: 1,
      occurredAt: at("2026-12-20T10:00:00"),
      data: {
        employeeId: acmeSeed.active.employeeId,
        month: "2026-11",
        revision: 1,
        days,
        totals: timotimeTimesheetTotals(days),
      },
    });
    expect(await consumer.handle(lateTimesheet)).toBe("processed");

    fakeCore.anonymizeEmployee(acme.id, acmeSeed.active.employeeId);
    const page = await getMachineCoreClient().listProductEvents({ path: { productKey: "hirahr" }, query: {} });
    for (const event of page.items) {
      expect(await consumer.handle(event)).toBe("processed");
    }

    const allCounts = await removedCompanyRows(acme.id);
    const rows = Object.fromEntries(Object.entries(allCounts).filter(([name]) => name !== "company_removals"));
    expect(Object.values(rows).every((count) => count === 0)).toBe(true);
  });

  it("czeka na zapis zdarzenia, które już trwa", async () => {
    let finishEvent = () => {};
    const eventPaused = new Promise<void>((resolve) => (finishEvent = resolve));
    let eventStarted = () => {};
    const started = new Promise<void>((resolve) => (eventStarted = resolve));
    const event = getDb().$transaction(async (tx) => {
      expect(await isCompanyRemoved(tx, acme.id)).toBe(false);
      eventStarted();
      await eventPaused;
    });
    await started;
    let marked = false;
    const marking = markCompanyRemoved(getDb(), { organizationId: acme.id, requestId: uuidv7() }).then(() => {
      marked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(marked).toBe(false);
    finishEvent();
    await Promise.all([event, marking]);
    expect(await getDb().$transaction((tx) => isCompanyRemoved(tx, acme.id))).toBe(true);
  });

  it("baza nie usuwa danych firmy bez zlecenia ani innej firmy i zachowuje ochronę zatrzymanych akt", async () => {
    // Bez wpisu w company_removals tryb usuwania nie widzi żadnej tabeli z RLS
    const withoutMarker = await removedCompanyRows(acme.id);
    for (const table of RLS_TABLES) {
      expect(withoutMarker[table]).toBe(0);
    }
    expect(await withCompanyRemoval(getDb(), acme.id, (tx) => tx.employmentContract.deleteMany())).toEqual({
      count: 0,
    });
    expect(await withCompanyRemoval(getDb(), acme.id, (tx) => tx.employeeProfile.deleteMany())).toEqual({ count: 0 });
    await expect(
      withCompanyRemoval(getDb(), acme.id, (tx) => tx.personRemoval.deleteMany({ where: { organizationId: acme.id } })),
    ).rejects.toThrow(/znika tylko razem z firmą/);

    // Poza trybem usuwania firmy zatrzymane akta Jana pozostają ściśle chronione
    await expect(
      withUser(getDb(), acmeSeed.active, (tx) =>
        tx.employmentContract.delete({ where: { id: acmeSeed.removedContractId } }),
      ),
    ).rejects.toThrow(/Dane tej osoby usunięto/);
    await expect(
      withUser(getDb(), acmeSeed.active, (tx) => tx.employeeDocument.delete({ where: { id: acmeSeed.removedDocId } })),
    ).rejects.toThrow(/Dane tej osoby usunięto/);
    const removedProfileDelete = await getDb().$transaction(async (tx) => {
      await applyPersonRemovalScope(tx, acme.id, acmeSeed.removed.employeeId);
      return tx.employeeProfile.deleteMany({ where: { employeeId: acmeSeed.removed.employeeId } });
    });
    expect(removedProfileDelete).toEqual({ count: 0 });

    await markCompanyRemoved(getDb(), { organizationId: acme.id, requestId: uuidv7() });
    const before = await betaRows();
    await withCompanyRemoval(getDb(), acme.id, async (tx) => {
      expect(await tx.employmentContract.deleteMany({ where: { organizationId: beta.id } })).toEqual({ count: 0 });
      expect(await tx.employeeTimesheet.deleteMany({ where: { organizationId: beta.id } })).toEqual({ count: 0 });
      // Tryb usuwania niczego nie zmienia ani nie dodaje
      expect(await tx.position.updateMany({ data: { description: "zmiana" } })).toEqual({ count: 0 });
      expect(await tx.employeeTimesheet.updateMany({ data: { revision: 99 } })).toEqual({ count: 0 });
    });
    await expect(
      withCompanyRemoval(getDb(), acme.id, (tx) =>
        tx.position.create({ data: { id: uuidv7(), organizationId: acme.id, name: "Zabronione" } }),
      ),
    ).rejects.toThrow();
    expect(await betaRows()).toEqual(before);

    // Zwykły kontekst firmy z wpisem nie zyskuje nowych praw DELETE
    expect(await withUser(getDb(), acmeSeed.active, (tx) => tx.outboxEvent.deleteMany())).toEqual({ count: 0 });
    expect(await withUser(getDb(), acmeSeed.active, (tx) => tx.position.deleteMany())).toEqual({ count: 0 });
    expect(await withUser(getDb(), acmeSeed.active, (tx) => tx.employeeProfile.deleteMany())).toEqual({ count: 0 });
  });

  it("zna każdą tabelę, a każda tabela z RLS pozwala na usunięcie firmy", async () => {
    expect([...DELETED_MODELS, ...Object.keys(KEPT_MODELS)].sort()).toEqual(Object.keys(Prisma.ModelName).sort());
    const unprotected = await getDb().$queryRaw<{ name: string }[]>`
      SELECT c.relname AS "name" FROM pg_class c
      WHERE c.relrowsecurity
        AND (SELECT count(*) FROM pg_policy p
             WHERE p.polrelid = c.oid AND p.polname IN ('company_removal_select', 'company_removal_delete')) <> 2`;
    expect(unprotected).toEqual([]);
  });
});
