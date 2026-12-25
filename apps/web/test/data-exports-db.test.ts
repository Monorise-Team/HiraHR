/**
 * K-26 (ADR-0120): część HiraHR w eksporcie danych firmy. Prawdziwy PostgreSQL z RLS, atrapa Core
 * i magazyn plików w pamięci.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import { timotimeTimesheetTotals, uuidv7 } from "@monorise-team/events";
import { CoreApiError } from "@monorise-team/sdk";
import type { ExportWriter } from "@monorise-team/sdk/exports";
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { Prisma, withCompanyExport, withOrganizationSystem, withUser } from "@hirahr/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "@/server/api";
import { getMachineCoreClient, resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import {
  CORE_AUDIT_WRITE_SCOPE,
  CORE_DATA_REQUESTS_WRITE_SCOPE,
  CORE_DIRECTORY_READ_SCOPE,
  CORE_EVENTS_PUBLISH_SCOPE,
  CORE_EVENTS_READ_SCOPE,
  CORE_NOTIFICATIONS_SEND_SCOPE,
  CORE_PERMISSIONS_READ_SCOPE,
} from "@/server/core-machine";
import {
  collectCompanyData,
  createHiraHRDataExports,
  DataExportError,
  EXPORTED_MODELS,
  NOT_EXPORTED_MODELS,
  type CollectOptions,
} from "@/server/data-exports";
import { getDb } from "@/server/db";
import { buildDocumentStorageKey, computeSha256Hex } from "@/server/document-helpers";
import { documentRecordId } from "@/server/documents-service";
import { createCoreEventConsumer } from "@/server/event-feed";
import { encryptBytes, encryptField, generateKeyEntry } from "@/server/field-encryption";
import { createHiraHRPersonRemovals } from "@/server/person-removals";
import { onlyCompanies } from "./own-companies-db";

const FAKE_CORE_URL = "http://core.data-exports-db.test";
const CLIENT = { clientId: "hirahr-web", clientSecret: "sekret-klienta-tylko-do-testow" };
const at = (value: string) => new Date(`${value}Z`);

// Poprawne dane testowe (nie należą do prawdziwych osób)
const TEST_PESEL = "90010112318";
const TEST_IBAN = "PL61109010140000071219812874";
const TEST_ID_DOCUMENT = "ABC123456";
const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Title (Akta osobowe) >>\nendobj\n%%EOF", "utf8");

interface Person {
  organizationId: string;
  accountId: string;
  employeeId: string;
}

type Row = Record<string, unknown>;

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let beta: FakeOrganizationBuilder;
let ewa: Person;
let anna: Person;
let jan: Person;
let filesByKey: Map<string, Uint8Array>;
const seededPeople: Person[] = [];

const addPerson = (organization: FakeOrganizationBuilder, firstName: string, lastName: string): Person => {
  const { accountId, employeeId } = organization.addEmployee({ firstName, lastName, products: ["hirahr"] });
  const person = { organizationId: organization.id, accountId, employeeId };
  seededPeople.push(person);
  return person;
};

async function seedPersonRecords(
  person: Person,
  actor: Person,
  options: { prefix?: string; endDate?: string; fileName?: string; category?: "A" | "OTHER" } = {},
) {
  const db = getDb();
  const prefix = options.prefix ?? "";
  const positionId = uuidv7();
  const contractId = uuidv7();
  const docId = uuidv7();
  const storageKey = buildDocumentStorageKey({
    organizationId: person.organizationId,
    employeeId: person.employeeId,
    documentId: docId,
  });
  const encryptedPdf = encryptBytes(SAMPLE_PDF, {
    organizationId: person.organizationId,
    recordId: documentRecordId(person.employeeId, docId),
    field: "file",
  });
  filesByKey.set(storageKey, encryptedPdf.data);

  const peselEncrypted = encryptField(TEST_PESEL, {
    organizationId: person.organizationId,
    recordId: person.employeeId,
    field: "pesel",
  });
  const salaryEncrypted = encryptField(JSON.stringify({ amount: "9000.00", currency: "PLN", period: "MONTH" }), {
    organizationId: person.organizationId,
    recordId: contractId,
    field: "salary",
  });

  await withUser(db, actor, async (tx) => {
    await tx.position.create({
      data: {
        id: positionId,
        organizationId: person.organizationId,
        name: `${prefix}Księgowa ${positionId.slice(-6)}`,
        description: `${prefix}Opis`,
      },
    });
    await tx.employeeProfile.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        dateOfBirth: at("1990-01-01T00:00:00"),
        personalEmail: `${prefix}osoba@firma.test`,
        personalPhone: "+48 600 100 200",
        homeAddress: { street: "Długa 1", postalCode: "00-001", city: "Warszawa" },
        peselEncrypted,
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
        updatedByAccountId: actor.accountId,
      },
    });
    await tx.employmentContract.create({
      data: {
        id: contractId,
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        type: "FIXED_TERM",
        startDate: at("2026-01-01T00:00:00"),
        endDate: at(`${options.endDate ?? "2026-11-30"}T00:00:00`),
        fteNumerator: 1,
        fteDenominator: 1,
        positionId,
        salaryEncrypted,
        notes: `${prefix}Notatka umowy`,
        createdByAccountId: actor.accountId,
      },
    });
    await tx.leaveEntitlement.create({
      data: {
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        year: 2026,
        baseDays: 26,
        entitledDays: 26,
        carriedOverDays: 0,
        notes: `${prefix}Saldo`,
        updatedByAccountId: actor.accountId,
      },
    });
    await tx.leaveRequest.create({
      data: {
        id: uuidv7(),
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        type: "VACATION",
        startDate: at("2026-07-06T00:00:00"),
        endDate: at("2026-07-10T00:00:00"),
        workingDays: 5,
        status: "APPROVED",
        note: `${prefix}Urlop`,
        requestedByAccountId: person.accountId,
        decidedByAccountId: actor.accountId,
        decidedAt: at("2026-06-20T09:00:00"),
      },
    });
    await tx.employeeDocument.create({
      data: {
        id: docId,
        organizationId: person.organizationId,
        employeeId: person.employeeId,
        category: options.category ?? "A",
        title: `${prefix}Kwestionariusz`,
        fileName: options.fileName ?? "kwestionariusz.pdf",
        contentType: "application/pdf",
        sizeBytes: SAMPLE_PDF.byteLength,
        sha256: computeSha256Hex(SAMPLE_PDF),
        storageKey,
        encryptionKeyId: encryptedPdf.keyId,
        visibleToEmployee: true,
        notes: `${prefix}Notatka dokumentu`,
        uploadedByAccountId: actor.accountId,
      },
    });
    await tx.sensitiveAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: person.organizationId,
        actorAccountId: actor.accountId,
        employeeId: person.employeeId,
        action: "READ",
        fields: ["pesel"],
      },
    });
    await tx.documentAccessLog.create({
      data: {
        id: uuidv7(),
        organizationId: person.organizationId,
        actorAccountId: actor.accountId,
        employeeId: person.employeeId,
        documentId: docId,
        documentTitle: `${prefix}Kwestionariusz`,
        category: options.category ?? "A",
        action: "UPLOAD",
      },
    });
    const { organizationId, employeeId } = person;
    const updatedByAccountId = actor.accountId;
    await tx.laborCostSettings.createMany({
      data: [{ organizationId, employmentSurchargeBp: 2048, updatedByAccountId }],
      skipDuplicates: true,
    });
    await tx.employeeCostUnit.create({ data: { organizationId, employeeId, unitId: uuidv7(), updatedByAccountId } });
    await tx.laborCostPublication.createMany({
      data: [
        {
          organizationId,
          month: "2026-11",
          revision: 2,
          fingerprint: "a".repeat(64),
          employeeCount: 3,
          missingCount: 1,
          publishedAt: at("2026-12-02T08:00:00"),
          publishedByAccountId: actor.accountId,
        },
      ],
      skipDuplicates: true,
    });
  });

  await withOrganizationSystem(db, person.organizationId, async (tx) => {
    const { organizationId, employeeId } = person;
    const projectId = uuidv7();
    await tx.kivotasksProject.create({
      data: { organizationId, projectId, name: `${prefix}Portal klienta`, resourceVersion: 1 },
    });
    await tx.employeeProjectMonth.create({
      data: {
        organizationId,
        employeeId,
        month: "2026-11",
        resourceVersion: 1,
        projects: [{ projectId, minutes: 600 }],
        otherMinutes: 30,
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
        days: [
          {
            date: "2026-11-02",
            workMinutes: 480,
            normMinutes: 480,
            overtimeMinutes: 0,
            nightMinutes: 0,
            dayOff: false,
            absent: false,
          },
        ],
        totals: { ...timotimeTimesheetTotals([]) },
        approvedAt: at("2026-12-01T08:00:00"),
      },
    });
  });

  return { positionId, contractId, docId, storageKey, peselEncrypted, salaryEncrypted };
}

async function removeInCore(person: Person) {
  fakeCore.anonymizeEmployee(person.organizationId, person.employeeId);
  const page = await getMachineCoreClient().listProductEvents({ path: { productKey: "hirahr" }, query: {} });
  const event = page.items.find(
    (item) => item.type === "organization.employee.anonymized" && item.resourceId === person.employeeId,
  );
  if (!event) throw new Error("Atrapa Core nie wysłała zdarzenia");
  await createCoreEventConsumer(getDb()).handle(event);
}

async function collect(organizationId: string, options: Partial<CollectOptions> = {}) {
  const tables = new Map<string, Row[]>();
  const files: Array<{ path: string; data: Uint8Array }> = [];
  const writer: ExportWriter = {
    addTable: async ({ name, columns, rows }) => {
      const list: Row[] = [];
      for await (const row of rows) {
        list.push(Object.fromEntries(columns.map(({ key, value }) => [key, value(row)])));
      }
      tables.set(name, list);
    },
    addFile: async (file) => {
      files.push({ path: file.path, data: new Uint8Array(file.data) });
    },
    describeFolder: () => {},
  };
  const job = { organizationId, organizationName: "Acme", exportId: uuidv7(), attempt: 1 };
  await collectCompanyData(writer, job, new AbortController().signal, {
    db: getDb(),
    core: options.core ?? getMachineCoreClient(),
    readFile:
      options.readFile ??
      (async (key) => {
        const bytes = filesByKey.get(key);
        if (!bytes) throw new ApiFailure(404, "NOT_FOUND", "Brak");
        return bytes;
      }),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
  });
  return { tables, files };
}

describe("eksport danych firmy (PostgreSQL)", () => {
  beforeAll(async () => {
    setCoreRetryForTests(false);
    fakeCore = await createFakeCore({
      issuer: FAKE_CORE_URL,
      coreApiUrl: FAKE_CORE_URL,
      now: () => at("2026-12-22T10:00:00"),
      products: [
        {
          key: "hirahr",
          ...CLIENT,
          scopes: [
            CORE_PERMISSIONS_READ_SCOPE,
            CORE_DIRECTORY_READ_SCOPE,
            CORE_EVENTS_READ_SCOPE,
            CORE_EVENTS_PUBLISH_SCOPE,
            CORE_NOTIFICATIONS_SEND_SCOPE,
            CORE_AUDIT_WRITE_SCOPE,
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
    resetMachineCoreTokenCache();
    filesByKey = new Map();
    vi.stubGlobal("fetch", fakeCore.fetch);

    acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
    acme.grantEntitlement("hirahr");
    beta = fakeCore.organization({ name: "Beta", domain: "beta.test" });
    beta.grantEntitlement("hirahr");
    ewa = addPerson(acme, "Ewa", "Kadrowa");
    anna = addPerson(acme, "Anna", "Nowak");
    jan = addPerson(acme, "Jan", "Kowalski");
  });

  afterEach(async () => {
    const people = seededPeople.splice(0);
    for (const person of people) {
      const existing = new Set(fakeCore.dataRequests(person.organizationId).map((entry) => entry.employeeId));
      if (!existing.has(person.employeeId)) {
        await removeInCore(person);
      }
    }
    await createHiraHRPersonRemovals({
      db: onlyCompanies(() => [acme.id, beta.id]),
      now: () => at("2050-01-01T10:00:00").getTime(),
      store: { deleteFile: async () => {}, onStorageChanged: () => {} },
    }).runOnce();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    setCoreRetryForTests();
    await getDb().$disconnect();
  });

  it("odbiera zlecenie z Core, wysyła archiwum i potwierdza swoją część", async () => {
    await seedPersonRecords(anna, ewa);
    const { id } = fakeCore.requestDataExport(acme.id);
    await createHiraHRDataExports({
      readFile: async (key) => filesByKey.get(key)!,
    }).runOnce();
    expect(fakeCore.dataExports(acme.id)).toMatchObject([
      {
        id,
        parts: [
          { product: null, completedAt: null },
          { product: "hirahr", completedAt: expect.any(String), files: [{ name: "hirahr-1.zip" }] },
        ],
      },
    ]);
  });

  it("oddaje wszystkie tabele i dokumenty firmy (także usuniętej osoby), bez danych innej firmy i bez dopisywania do dzienników", async () => {
    const annaData = await seedPersonRecords(anna, ewa);
    const janData = await seedPersonRecords(jan, ewa, { fileName: "akta-jana.pdf" });
    const ola = addPerson(beta, "Ola", "Obca");
    await seedPersonRecords(ola, ola, { prefix: "TAJNE_BETA_" });

    await removeInCore(jan);

    const sensitiveCountBefore = await withUser(getDb(), ewa, (tx) => tx.sensitiveAccessLog.count());
    const documentLogCountBefore = await withUser(getDb(), ewa, (tx) => tx.documentAccessLog.count());

    const { tables, files } = await collect(acme.id);

    expect([...tables.keys()]).toEqual([
      "stanowiska",
      "dane-pracownikow",
      "umowy",
      "wymiar-urlopow",
      "wnioski-urlopowe",
      "dokumenty",
      "ewidencja-czasu",
      "dni-ewidencji-czasu",
      "narzuty-pracodawcy",
      "jednostki-kosztow",
      "projekty-kivotasks",
      "czas-na-projektach",
      "przekazane-koszty-pracy",
      "dostep-do-danych-wrazliwych",
      "dostep-do-dokumentow",
    ]);
    expect(tables.get("dane-pracownikow")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          employee: "Anna Nowak",
          pesel: TEST_PESEL,
          bankAccount: TEST_IBAN,
          idDocumentNumber: TEST_ID_DOCUMENT,
        }),
        expect.objectContaining({
          employee: expect.stringMatching(/^Usunięta osoba #\d+$/),
          pesel: TEST_PESEL,
          bankAccount: null,
          idDocumentNumber: null,
        }),
      ]),
    );
    expect(tables.get("dokumenty")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: annaData.docId, fileIncluded: true }),
        expect.objectContaining({ id: janData.docId, fileIncluded: true }),
      ]),
    );
    expect(files.map((file) => Buffer.from(file.data))).toEqual([SAMPLE_PDF, SAMPLE_PDF]);

    // Koszty pracy: czas na projektach Jana zniknął razem z jego danymi, a sum ani kosztu osób tu nie ma
    expect(tables.get("narzuty-pracodawcy")).toMatchObject([
      { employment: 20.48, mandate: null, updatedBy: "Ewa Kadrowa" },
    ]);
    expect(tables.get("jednostki-kosztow")).toMatchObject([{ employee: "Anna Nowak" }]);
    expect(tables.get("projekty-kivotasks")).toHaveLength(2);
    expect(tables.get("czas-na-projektach")).toMatchObject([
      { employee: "Anna Nowak", month: "2026-11", projectId: expect.any(String), minutes: 600 },
      { employee: "Anna Nowak", month: "2026-11", projectId: null, minutes: 30 },
    ]);
    expect(tables.get("przekazane-koszty-pracy")).toMatchObject([
      { month: "2026-11", revision: 2, employeeCount: 3, missingCount: 1, publishedBy: "Ewa Kadrowa" },
    ]);

    const serialized = JSON.stringify([...tables.values()]);
    expect(serialized).not.toContain("TAJNE_BETA_");
    expect(serialized).not.toContain(annaData.peselEncrypted);
    expect(serialized).not.toContain(annaData.salaryEncrypted);
    expect(serialized).not.toContain(annaData.storageKey);

    expect(await withUser(getDb(), ewa, (tx) => tx.sensitiveAccessLog.count())).toBe(sensitiveCountBefore);
    expect(await withUser(getDb(), ewa, (tx) => tx.documentAccessLog.count())).toBe(documentLogCountBefore);
  });

  it("czyta tabele stronami kursorem i obsługuje brak obiektu oraz błąd magazynu", async () => {
    const docIds: string[] = [];
    const positionIds: string[] = [];
    await withUser(getDb(), ewa, async (tx) => {
      for (let index = 0; index < 5; index += 1) {
        const positionId = uuidv7();
        positionIds.push(positionId);
        await tx.position.create({
          data: {
            id: positionId,
            organizationId: acme.id,
            name: `Stanowisko ${index + 1}`,
          },
        });
        const docId = uuidv7();
        docIds.push(docId);
        const storageKey = buildDocumentStorageKey({
          organizationId: acme.id,
          employeeId: anna.employeeId,
          documentId: docId,
        });
        const encryptedPdf = encryptBytes(SAMPLE_PDF, {
          organizationId: acme.id,
          recordId: documentRecordId(anna.employeeId, docId),
          field: "file",
        });
        filesByKey.set(storageKey, encryptedPdf.data);
        await tx.employeeDocument.create({
          data: {
            id: docId,
            organizationId: acme.id,
            employeeId: anna.employeeId,
            category: "A",
            title: `Dokument ${index + 1}`,
            fileName: `plik-${index + 1}.pdf`,
            contentType: "application/pdf",
            sizeBytes: SAMPLE_PDF.byteLength,
            sha256: computeSha256Hex(SAMPLE_PDF),
            storageKey,
            encryptionKeyId: encryptedPdf.keyId,
            visibleToEmployee: true,
            uploadedByAccountId: ewa.accountId,
          },
        });
      }
    });
    const sortedDocIds = [...docIds].sort();
    const sortedPositionIds = [...positionIds].sort();
    for (const pageSize of [2, 5]) {
      const { tables } = await collect(acme.id, { pageSize });
      expect(tables.get("stanowiska")!.map((row) => row.id)).toEqual(sortedPositionIds);
      expect(tables.get("dokumenty")!.map((row) => row.id)).toEqual(sortedDocIds);
    }

    const missing = await collect(acme.id, {
      readFile: async () => {
        throw new ApiFailure(404, "NOT_FOUND", "Brak");
      },
    });
    expect(missing.tables.get("dokumenty")!.every((row) => row.fileIncluded === false)).toBe(true);

    await expect(
      collect(acme.id, {
        readFile: async (key) => {
          throw new Error(`Awaria magazynu ${key}`);
        },
      }),
    ).rejects.toThrow(DataExportError);
  });

  it("błąd odszyfrowania podaje tylko tabelę i identyfikator wiersza", async () => {
    const oldKey = generateKeyEntry("old1");
    process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = oldKey;
    const annaData = await seedPersonRecords(anna, ewa);
    process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("new1");

    const error = await collect(acme.id).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DataExportError);
    expect((error as Error).message).toBe(
      `Nie udało się odszyfrować pola w tabeli employee_profiles (wiersz ${anna.employeeId})`,
    );
    expect((error as Error).message).not.toContain(TEST_PESEL);
    expect((error as Error).message).not.toContain(annaData.peselEncrypted);
  });

  it("po końcu dostępu oddaje dane bez nazwisk, a przy awarii Core przerywa próbę", async () => {
    await seedPersonRecords(anna, ewa);
    const failing = (status: number) => ({
      listProductDirectoryEmployees: () =>
        Promise.reject(new CoreApiError({ status, code: "X", message: "Odmowa", details: [], requestId: "r" })),
    });
    const { tables } = await collect(acme.id, { core: failing(403) });
    expect(tables.get("dane-pracownikow")).toMatchObject([{ employee: undefined, employeeId: anna.employeeId }]);
    await expect(collect(acme.id, { core: failing(503) })).rejects.toThrow("Odmowa");
  });

  it("nie pozwala nic zapisać w transakcji eksportu", async () => {
    await expect(
      withCompanyExport(getDb(), acme.id, (tx) =>
        tx.employmentContract.deleteMany({ where: { organizationId: acme.id } }),
      ),
    ).rejects.toThrow(/read-only transaction/);
  });

  it("zna każdą tabelę w bazie", () => {
    expect([...EXPORTED_MODELS, ...Object.keys(NOT_EXPORTED_MODELS)].sort()).toEqual(
      Object.keys(Prisma.ModelName).sort(),
    );
  });
});
