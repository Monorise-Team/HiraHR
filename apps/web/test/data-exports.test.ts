/**
 * Testy jednostkowe części HiraHR w eksporcie danych firmy (K-26, ADR-0120) bez PostgreSQL:
 * kompletność listy modeli Prisma, odszyfrowywanie pól i plików, brak wycieku jawnych wartości
 * i szyfrogramów przy błędach, stronicowanie kursorem, błędy magazynu, budzenie zdarzeniem
 * oraz pełne wykonanie pętli wobec atrapy Core.
 */
import { organizationDataExportRequested, timotimeTimesheetTotals, uuidv7 } from "@monorise-team/events";
import { CoreApiError } from "@monorise-team/sdk";
import type { ExportWriter } from "@monorise-team/sdk/exports";
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { Prisma, type PrismaClient } from "@hirahr/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure } from "@/server/api";
import { config, DEFAULT_DATA_EXPORTS_INTERVAL_MS } from "@/server/config";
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
import * as dataExportsModule from "@/server/data-exports";
import {
  collectCompanyData,
  createHiraHRDataExports,
  DataExportError,
  EXPORTED_MODELS,
  NOT_EXPORTED_MODELS,
  type CollectOptions,
} from "@/server/data-exports";
import { buildDocumentStorageKey, computeSha256Hex } from "@/server/document-helpers";
import { documentRecordId } from "@/server/documents-service";
import { createCoreEventConsumer, type EventFeedDb, type EventFeedTx } from "@/server/event-feed";
import { encryptBytes, encryptField, generateKeyEntry } from "@/server/field-encryption";

const FAKE_CORE_URL = "http://core.data-exports-unit.test";
const CLIENT = { clientId: "hirahr-web", clientSecret: "sekret-klienta-tylko-do-testow" };
const at = (value: string) => new Date(`${value}Z`);

// Poprawne dane testowe (nie należą do prawdziwych osób)
const TEST_PESEL = "90010112318";
const TEST_IBAN = "PL61109010140000071219812874";
const TEST_ID_DOCUMENT = "ABC123456";
const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Title (Akta osobowe) >>\nendobj\n%%EOF", "utf8");
const SECRET_SALARY = "12345.67";

type Row = Record<string, unknown>;

interface RecordedFile {
  path: string;
  data: Uint8Array;
}

interface FakeStore {
  positions: Row[];
  employeeProfiles: Row[];
  employmentContracts: Row[];
  leaveEntitlements: Row[];
  leaveRequests: Row[];
  employeeDocuments: Row[];
  employeeTimesheets: Row[];
  sensitiveAccessLogs: Row[];
  documentAccessLogs: Row[];
}

interface FakeTxOptions {
  sqlLog: string[];
  setConfigs: Array<{ orgId: string; accountId: string; outboxWorker: string; removedEmployeeId: string }>;
}

function emptyStore(): FakeStore {
  return {
    positions: [],
    employeeProfiles: [],
    employmentContracts: [],
    leaveEntitlements: [],
    leaveRequests: [],
    employeeDocuments: [],
    employeeTimesheets: [],
    sensitiveAccessLogs: [],
    documentAccessLogs: [],
  };
}

function filterByStringCursor(
  rows: readonly Row[],
  orgId: string,
  field: string,
  gt: string | undefined,
  take: number,
): Row[] {
  return rows
    .filter((row) => row.organizationId === orgId && (gt === undefined || String(row[field]) > gt))
    .sort((a, b) => String(a[field]).localeCompare(String(b[field])))
    .slice(0, take);
}

function filterByCompositeCursor(
  rows: readonly Row[],
  orgId: string,
  secondField: string,
  where: { OR?: Array<Record<string, unknown>> } | undefined,
  take: number,
): Row[] {
  let filtered = rows.filter((row) => row.organizationId === orgId);
  const orClause = where?.OR;
  if (orClause && orClause.length === 2) {
    const gtEmployee = String((orClause[0]?.employeeId as { gt?: string } | undefined)?.gt ?? "");
    const eqEmployee = String(orClause[1]?.employeeId ?? "");
    const gtSecond = (orClause[1]?.[secondField] as { gt?: string | number } | undefined)?.gt;
    filtered = filtered.filter((row) => {
      const emp = String(row.employeeId);
      if (emp > gtEmployee) return true;
      if (emp === eqEmployee) {
        return secondField === "year"
          ? Number(row[secondField]) > Number(gtSecond)
          : String(row[secondField]) > String(gtSecond);
      }
      return false;
    });
  }
  return filtered
    .sort((a, b) => {
      const empCmp = String(a.employeeId).localeCompare(String(b.employeeId));
      if (empCmp !== 0) return empCmp;
      return secondField === "year"
        ? Number(a[secondField]) - Number(b[secondField])
        : String(a[secondField]).localeCompare(String(b[secondField]));
    })
    .slice(0, take);
}

function createFakeDb(store: FakeStore): { db: PrismaClient; txLog: FakeTxOptions } {
  const txLog: FakeTxOptions = { sqlLog: [], setConfigs: [] };
  const positionById = (id: unknown) => store.positions.find((row) => row.id === id);

  const db = {
    async $transaction<R>(fn: (tx: unknown) => Promise<R>): Promise<R> {
      let currentOrgId = "";
      const tx = {
        async $executeRaw(query: TemplateStringsArray, ...values: unknown[]) {
          const text = query.join("?");
          txLog.sqlLog.push(text);
          if (text.includes("set_config('app.organization_id'")) {
            currentOrgId = String(values[0] ?? "");
            txLog.setConfigs.push({
              orgId: currentOrgId,
              accountId: text.includes("'app.account_id', ''") ? "" : "set",
              outboxWorker: text.includes("'app.outbox_worker', ''") ? "" : "set",
              removedEmployeeId: text.includes("'app.removed_employee_id', ''") ? "" : "set",
            });
          }
          return 0;
        },
        position: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.positions, currentOrgId, "id", where.id?.gt, take),
        },
        employeeProfile: {
          findMany: async ({ where, take }: { where: { employeeId?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.employeeProfiles, currentOrgId, "employeeId", where.employeeId?.gt, take),
        },
        employmentContract: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.employmentContracts, currentOrgId, "id", where.id?.gt, take).map((row) => ({
              ...row,
              position: row.positionId ? { name: String(positionById(row.positionId)?.name ?? "") } : null,
            })),
        },
        leaveEntitlement: {
          findMany: async ({ where, take }: { where: { OR?: Array<Record<string, unknown>> }; take: number }) =>
            filterByCompositeCursor(store.leaveEntitlements, currentOrgId, "year", where, take),
        },
        leaveRequest: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.leaveRequests, currentOrgId, "id", where.id?.gt, take),
        },
        employeeDocument: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.employeeDocuments, currentOrgId, "id", where.id?.gt, take),
        },
        employeeTimesheet: {
          findMany: async ({ where, take }: { where: { OR?: Array<Record<string, unknown>> }; take: number }) =>
            filterByCompositeCursor(store.employeeTimesheets, currentOrgId, "month", where, take),
        },
        // Koszty pracy (K-19) sprawdza test na prawdziwej bazie
        ...Object.fromEntries(
          [
            "laborCostSettings",
            "employeeCostUnit",
            "kivotasksProject",
            "employeeProjectMonth",
            "laborCostPublication",
          ].map((model) => [model, { findMany: async () => [] }]),
        ),
        sensitiveAccessLog: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.sensitiveAccessLogs, currentOrgId, "id", where.id?.gt, take),
        },
        documentAccessLog: {
          findMany: async ({ where, take }: { where: { id?: { gt?: string } }; take: number }) =>
            filterByStringCursor(store.documentAccessLogs, currentOrgId, "id", where.id?.gt, take),
        },
      };
      return fn(tx);
    },
  } as unknown as PrismaClient;

  return { db, txLog };
}

async function collect(
  store: FakeStore,
  organizationId: string,
  options: Partial<CollectOptions> = {},
): Promise<{
  tables: Map<string, Row[]>;
  descriptions: Map<string, string>;
  files: RecordedFile[];
  folders: Map<string, string>;
  txLog: FakeTxOptions;
}> {
  const { db, txLog } = createFakeDb(store);
  const tables = new Map<string, Row[]>();
  const descriptions = new Map<string, string>();
  const files: RecordedFile[] = [];
  const folders = new Map<string, string>();
  const writer: ExportWriter = {
    addTable: async ({ name, description, columns, rows }) => {
      descriptions.set(name, description);
      const list: Row[] = [];
      for await (const row of rows) {
        list.push(Object.fromEntries(columns.map(({ key, value }) => [key, value(row)])));
      }
      tables.set(name, list);
    },
    addFile: async (file) => {
      files.push({ path: file.path, data: new Uint8Array(file.data) });
    },
    describeFolder: (folder, description) => {
      folders.set(folder, description);
    },
  };
  const job = { organizationId, organizationName: "Acme", exportId: uuidv7(), attempt: 1 };
  await collectCompanyData(writer, job, new AbortController().signal, {
    db,
    core: options.core ?? getMachineCoreClient(),
    readFile: options.readFile ?? (async () => Promise.reject(new ApiFailure(404, "NOT_FOUND", "Brak"))),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
  });
  return { tables, descriptions, files, folders, txLog };
}

function seedCompanyData(
  store: FakeStore,
  filesByKey: Map<string, Uint8Array>,
  orgId: string,
  person: { employeeId: string; accountId: string },
  actorAccountId: string,
  options: { prefix?: string; category?: "A" | "B" | "C" | "D" | "E" | "OTHER"; fileName?: string } = {},
) {
  const prefix = options.prefix ?? "";
  const positionId = uuidv7();
  const contractId = uuidv7();
  const leaveId = uuidv7();
  const docId = uuidv7();
  const sensitiveLogId = uuidv7();
  const documentLogId = uuidv7();
  const storageKey = buildDocumentStorageKey({
    organizationId: orgId,
    employeeId: person.employeeId,
    documentId: docId,
  });
  const peselEncrypted = encryptField(TEST_PESEL, {
    organizationId: orgId,
    recordId: person.employeeId,
    field: "pesel",
  });
  const bankAccountEncrypted = encryptField(TEST_IBAN, {
    organizationId: orgId,
    recordId: person.employeeId,
    field: "bankAccount",
  });
  const idDocumentEncrypted = encryptField(TEST_ID_DOCUMENT, {
    organizationId: orgId,
    recordId: person.employeeId,
    field: "idDocumentNumber",
  });
  const salaryEncrypted = encryptField(JSON.stringify({ amount: SECRET_SALARY, currency: "PLN", period: "MONTH" }), {
    organizationId: orgId,
    recordId: contractId,
    field: "salary",
  });
  const encryptedPdf = encryptBytes(SAMPLE_PDF, {
    organizationId: orgId,
    recordId: documentRecordId(person.employeeId, docId),
    field: "file",
  });
  filesByKey.set(storageKey, encryptedPdf.data);

  store.positions.push({
    id: positionId,
    organizationId: orgId,
    name: `${prefix}Programistka`,
    description: `${prefix}Opis stanowiska`,
    archivedAt: null,
    createdAt: at("2026-01-01T08:00:00"),
    updatedAt: at("2026-01-01T08:00:00"),
  });
  store.employeeProfiles.push({
    organizationId: orgId,
    employeeId: person.employeeId,
    dateOfBirth: at("1990-01-01T00:00:00"),
    personalEmail: `${prefix}anna@acme.test`,
    personalPhone: "+48 600 100 200",
    homeAddress: { street: "Długa 1", postalCode: "00-001", city: "Warszawa", country: "Polska" },
    mailingAddress: { street: "Krótka 2", postalCode: "00-002", city: "Kraków", country: "Niemcy" },
    emergencyContact: { name: "Jan Kontakt", relation: "Brat", phone: "+48 600 000 001" },
    peselEncrypted,
    bankAccountEncrypted,
    idDocumentEncrypted,
    updatedByAccountId: actorAccountId,
    createdAt: at("2026-01-02T08:00:00"),
    updatedAt: at("2026-01-02T09:00:00"),
  });
  store.employmentContracts.push({
    id: contractId,
    organizationId: orgId,
    employeeId: person.employeeId,
    type: "INDEFINITE",
    startDate: at("2026-01-01T00:00:00"),
    endDate: null,
    fteNumerator: 1,
    fteDenominator: 1,
    positionId,
    salaryEncrypted,
    notes: `${prefix}Uwaga do umowy`,
    createdByAccountId: actorAccountId,
    createdAt: at("2026-01-01T08:00:00"),
    updatedAt: at("2026-01-01T08:00:00"),
  });
  store.leaveEntitlements.push({
    organizationId: orgId,
    employeeId: person.employeeId,
    year: 2026,
    baseDays: 26,
    entitledDays: 26,
    carriedOverDays: 2,
    notes: `${prefix}Saldo`,
    updatedByAccountId: actorAccountId,
    createdAt: at("2026-01-01T08:00:00"),
    updatedAt: at("2026-01-01T08:00:00"),
  });
  store.leaveRequests.push({
    id: leaveId,
    organizationId: orgId,
    employeeId: person.employeeId,
    type: "VACATION",
    startDate: at("2026-07-06T00:00:00"),
    endDate: at("2026-07-10T00:00:00"),
    workingDays: 5,
    status: "APPROVED",
    note: `${prefix}Urlop`,
    decisionNote: `${prefix}Zgoda`,
    requestedByAccountId: person.accountId,
    decidedByAccountId: actorAccountId,
    decidedAt: at("2026-06-20T09:00:00"),
    createdAt: at("2026-06-19T09:00:00"),
    updatedAt: at("2026-06-20T09:00:00"),
  });
  store.employeeDocuments.push({
    id: docId,
    organizationId: orgId,
    employeeId: person.employeeId,
    category: options.category ?? "A",
    title: `${prefix}Kwestionariusz`,
    fileName: options.fileName ?? "kwestionariusz.pdf",
    contentType: "application/pdf",
    sizeBytes: SAMPLE_PDF.byteLength,
    sha256: computeSha256Hex(SAMPLE_PDF),
    storageKey,
    encryptionKeyId: encryptedPdf.keyId,
    documentDate: at("2026-01-01T00:00:00"),
    visibleToEmployee: true,
    notes: `${prefix}Uwaga do dokumentu`,
    uploadedByAccountId: actorAccountId,
    createdAt: at("2026-01-03T08:00:00"),
    updatedAt: at("2026-01-03T08:00:00"),
  });
  const day = {
    date: "2026-11-02",
    workMinutes: 480,
    normMinutes: 480,
    overtimeMinutes: 0,
    nightMinutes: 0,
    dayOff: false,
    absent: false,
  };
  store.employeeTimesheets.push({
    organizationId: orgId,
    employeeId: person.employeeId,
    month: "2026-11",
    state: "APPROVED",
    resourceVersion: 1,
    revision: 1,
    days: [day],
    totals: timotimeTimesheetTotals([day]),
    approvedAt: at("2026-12-01T08:00:00"),
    reopenedAt: null,
    createdAt: at("2026-12-01T08:00:00"),
    updatedAt: at("2026-12-01T08:00:00"),
  });
  store.sensitiveAccessLogs.push({
    id: sensitiveLogId,
    organizationId: orgId,
    actorAccountId,
    employeeId: person.employeeId,
    action: "READ",
    fields: ["pesel", "salary"],
    createdAt: at("2026-02-01T10:00:00"),
  });
  store.documentAccessLogs.push({
    id: documentLogId,
    organizationId: orgId,
    actorAccountId,
    employeeId: person.employeeId,
    documentId: docId,
    documentTitle: `${prefix}Kwestionariusz`,
    category: options.category ?? "A",
    action: "UPLOAD",
    createdAt: at("2026-01-03T08:00:00"),
  });

  return {
    positionId,
    contractId,
    leaveId,
    docId,
    storageKey,
    peselEncrypted,
    bankAccountEncrypted,
    idDocumentEncrypted,
    salaryEncrypted,
    encryptedPdf: encryptedPdf.data,
  };
}

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let beta: FakeOrganizationBuilder;
let anna: { employeeId: string; accountId: string };
let ewa: { employeeId: string; accountId: string };
let removedPerson: { employeeId: string; accountId: string };
let store: FakeStore;
let filesByKey: Map<string, Uint8Array>;
const originalEnv = { ...process.env };

beforeAll(async () => {
  setCoreRetryForTests(false);
  fakeCore = await createFakeCore({
    issuer: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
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
  process.env = { ...originalEnv };
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
  resetMachineCoreTokenCache();
  vi.stubGlobal("fetch", fakeCore.fetch);

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  beta = fakeCore.organization({ name: "Beta", domain: "beta.test" });
  beta.grantEntitlement("hirahr");
  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: ["hirahr"] });
  removedPerson = acme.addEmployee({ firstName: "Jan", lastName: "Kowalski", products: ["hirahr"] });
  store = emptyStore();
  filesByKey = new Map();
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => setCoreRetryForTests());

describe("eksport danych firmy (testy jednostkowe)", () => {
  it("zna każdą tabelę w schemacie Prisma i każda nieeksportowana ma powód", () => {
    const exported = [...EXPORTED_MODELS];
    const notExported = Object.keys(NOT_EXPORTED_MODELS);
    expect(new Set(exported).size).toBe(exported.length);
    expect(exported.filter((name) => name in NOT_EXPORTED_MODELS)).toEqual([]);
    expect([...exported, ...notExported].sort()).toEqual(Object.keys(Prisma.ModelName).sort());
    for (const reason of Object.values(NOT_EXPORTED_MODELS)) {
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("eksportuje wszystkie 10 tabel, odszyfrowane dane i dokumenty (także usuniętej osoby), bez danych innej firmy", async () => {
    const seeded = seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId, {
      fileName: "umowa.pdf",
    });
    // Drugi dokument o tej samej nazwie pliku sprawdza rozróżnienie ścieżki w archiwum
    const duplicateDoc = seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId, {
      category: "A",
      fileName: "umowa.pdf",
    });
    // Osoba usunięta w Core: w katalogu ma już zamaskowaną nazwę „Usunięta osoba #1”
    fakeCore.anonymizeEmployee(acme.id, removedPerson.employeeId);
    const removedDoc = seedCompanyData(store, filesByKey, acme.id, removedPerson, ewa.accountId, {
      category: "B",
      fileName: "swiadectwo.pdf",
    });
    // Dane innej firmy nie mogą pojawić się w archiwum
    const foreign = beta.addEmployee({ firstName: "Ola", lastName: "Obca", products: ["hirahr"] });
    seedCompanyData(store, filesByKey, beta.id, foreign, foreign.accountId, { prefix: "TAJNE_BETA_" });

    const { tables, descriptions, files, folders, txLog } = await collect(store, acme.id, {
      readFile: async (key) => {
        const bytes = filesByKey.get(key);
        if (!bytes) throw new ApiFailure(404, "NOT_FOUND", "Brak");
        return bytes;
      },
    });

    // Każda transakcja odczytu jest tylko do odczytu i ustawia wyłącznie firmę bez konta osoby
    expect(txLog.sqlLog.some((sql) => sql.includes("SET TRANSACTION READ ONLY"))).toBe(true);
    expect(txLog.setConfigs.length).toBeGreaterThan(0);
    for (const cfg of txLog.setConfigs) {
      expect(cfg).toEqual({ orgId: acme.id, accountId: "", outboxWorker: "", removedEmployeeId: "" });
    }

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

    expect(descriptions.get("dane-pracownikow")).toMatch(/dane wrażliwe/i);
    expect(descriptions.get("dane-pracownikow")).toMatch(/bezpiecznie/i);
    expect(descriptions.get("umowy")).toMatch(/dane wrażliwe/i);
    expect(descriptions.get("umowy")).toMatch(/bezpiecznie/i);
    expect(folders.get("dokumenty")).toMatch(/bezpiecznie/i);

    expect(tables.get("dane-pracownikow")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          employee: "Anna Nowak",
          employeeId: anna.employeeId,
          dateOfBirth: "1990-01-01",
          homeAddress: "Długa 1, 00-001 Warszawa",
          mailingAddress: "Krótka 2, 00-002 Kraków, Niemcy",
          emergencyContact: "Jan Kontakt, Brat, +48 600 000 001",
          pesel: TEST_PESEL,
          bankAccount: TEST_IBAN,
          idDocumentNumber: TEST_ID_DOCUMENT,
          updatedBy: "Ewa Kadrowa",
        }),
      ]),
    );
    expect(tables.get("umowy")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: seeded.contractId,
          type: "Umowa na czas nieokreślony",
          fte: "1/1",
          position: "Programistka",
          salaryAmount: 12345.67,
          salaryCurrency: "PLN",
          salaryPeriod: "Miesięcznie",
          createdBy: "Ewa Kadrowa",
        }),
      ]),
    );
    expect(tables.get("wnioski-urlopowe")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "Urlop wypoczynkowy",
          status: "Zaakceptowany",
          decidedBy: "Ewa Kadrowa",
        }),
      ]),
    );
    expect(tables.get("ewidencja-czasu")).toEqual(
      expect.arrayContaining([expect.objectContaining({ month: "2026-11", state: "Zatwierdzony", workMinutes: 480 })]),
    );
    expect(tables.get("dni-ewidencji-czasu")).toHaveLength(3);
    expect(tables.get("dostep-do-danych-wrazliwych")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "Odczyt", fields: "PESEL, wynagrodzenie", actor: "Ewa Kadrowa" }),
      ]),
    );
    expect(tables.get("dostep-do-dokumentow")).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: "Dodanie", category: "Część A" })]),
    );

    const annaFolder = `dokumenty/A/anna-nowak-${anna.employeeId.slice(0, 8)}`;
    const expectedRemovedPrefix = `dokumenty/B/usunieta-osoba-1-${removedPerson.employeeId.slice(0, 8)}/swiadectwo.pdf`;
    expect(files.map((file) => file.path).sort()).toEqual(
      [
        `${annaFolder}/umowa.pdf`,
        `${annaFolder}/umowa-${duplicateDoc.docId.slice(0, 8)}.pdf`,
        expectedRemovedPrefix,
      ].sort(),
    );
    for (const file of files) {
      expect(Buffer.from(file.data)).toEqual(SAMPLE_PDF);
    }
    expect(tables.get("dokumenty")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: removedDoc.docId, fileIncluded: true, archivePath: expectedRemovedPrefix }),
      ]),
    );

    const serialized = JSON.stringify([...tables.values()]);
    expect(serialized).not.toContain("TAJNE_BETA_");
    expect(serialized).not.toContain(seeded.peselEncrypted);
    expect(serialized).not.toContain(seeded.bankAccountEncrypted);
    expect(serialized).not.toContain(seeded.idDocumentEncrypted);
    expect(serialized).not.toContain(seeded.salaryEncrypted);
    expect(serialized).not.toContain(seeded.storageKey);
    expect(serialized).not.toContain("encryptionKeyId");
    expect(serialized).not.toContain("v1.test1.");
  });

  it("czyta duże tabele stronami kursorem bez pominiętych ani powtórzonych wierszy", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const id = `00000000-0000-7000-8000-00000000000${index + 1}`;
      ids.push(id);
      store.positions.push({
        id,
        organizationId: acme.id,
        name: `Stanowisko ${index + 1}`,
        description: null,
        archivedAt: null,
        createdAt: at("2026-01-01T08:00:00"),
        updatedAt: at("2026-01-01T08:00:00"),
      });
      store.leaveEntitlements.push({
        organizationId: acme.id,
        employeeId: anna.employeeId,
        year: 2021 + index,
        baseDays: 26,
        entitledDays: 26,
        carriedOverDays: 0,
        notes: null,
        updatedByAccountId: ewa.accountId,
        createdAt: at("2026-01-01T08:00:00"),
        updatedAt: at("2026-01-01T08:00:00"),
      });
    }
    for (const pageSize of [2, 5]) {
      const { tables } = await collect(store, acme.id, { pageSize });
      expect(tables.get("stanowiska")!.map((row) => row.id)).toEqual(ids);
      expect(tables.get("wymiar-urlopow")!.map((row) => row.year)).toEqual([2021, 2022, 2023, 2024, 2025]);
    }
  });

  it("brak obiektu w magazynie oznacza fileIncluded: false, a inny błąd przerywa próbę bez wycieku klucza", async () => {
    const seeded = seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId, { fileName: "tajny-plik.pdf" });
    const missing = await collect(store, acme.id, {
      readFile: async () => {
        throw new ApiFailure(404, "NOT_FOUND", "Brak");
      },
    });
    expect(missing.files).toEqual([]);
    expect(missing.tables.get("dokumenty")).toEqual([
      expect.objectContaining({ id: seeded.docId, fileIncluded: false, archivePath: null }),
    ]);

    const error = await collect(store, acme.id, {
      readFile: async (key) => {
        throw new Error(`S3 offline dla ${key} tajny-plik.pdf`);
      },
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DataExportError);
    expect((error as Error).message).toBe(
      `Nie udało się pobrać pliku w tabeli employee_documents (wiersz ${seeded.docId})`,
    );
    expect((error as Error).message).not.toContain(seeded.storageKey);
    expect((error as Error).message).not.toContain("tajny-plik.pdf");
    expect((error as Error).cause).toBeUndefined();
  });

  it("błąd odszyfrowania pola lub pliku nie zawiera ani jawnej wartości, ani szyfrogramu i nic nie loguje", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // 1. Profil: szyfrogram z nieistniejącym kluczem (inna pula kluczy)
    const seeded = seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId);
    const oldRingEntry = generateKeyEntry("staryKlucz99");
    process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = oldRingEntry;
    const wrongKeyPeselCipher = encryptField(TEST_PESEL, {
      organizationId: acme.id,
      recordId: anna.employeeId,
      field: "pesel",
    });
    const wrongKeySalaryCipher = encryptField(
      JSON.stringify({ amount: SECRET_SALARY, currency: "PLN", period: "MONTH" }),
      { organizationId: acme.id, recordId: seeded.contractId, field: "salary" },
    );
    const wrongKeyFile = encryptBytes(SAMPLE_PDF, {
      organizationId: acme.id,
      recordId: documentRecordId(anna.employeeId, seeded.docId),
      field: "file",
    }).data;
    process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("nowyKlucz1");

    store.employeeProfiles[0]!.peselEncrypted = wrongKeyPeselCipher;
    const profileErr = await collect(store, acme.id).catch((err: unknown) => err);
    expect(profileErr).toBeInstanceOf(DataExportError);
    expect((profileErr as Error).message).toBe(
      `Nie udało się odszyfrować pola w tabeli employee_profiles (wiersz ${anna.employeeId})`,
    );
    expect((profileErr as Error).message).not.toContain(TEST_PESEL);
    expect((profileErr as Error).message).not.toContain(wrongKeyPeselCipher);
    expect((profileErr as Error).message).not.toContain("staryKlucz99");
    expect((profileErr as Error).cause).toBeUndefined();

    // 2. Umowa: błędny szyfrogram wynagrodzenia
    const validKey = generateKeyEntry("nowyKlucz1");
    process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = validKey;
    store.employeeProfiles[0]!.peselEncrypted = encryptField(TEST_PESEL, {
      organizationId: acme.id,
      recordId: anna.employeeId,
      field: "pesel",
    });
    store.employeeProfiles[0]!.bankAccountEncrypted = encryptField(TEST_IBAN, {
      organizationId: acme.id,
      recordId: anna.employeeId,
      field: "bankAccount",
    });
    store.employeeProfiles[0]!.idDocumentEncrypted = encryptField(TEST_ID_DOCUMENT, {
      organizationId: acme.id,
      recordId: anna.employeeId,
      field: "idDocumentNumber",
    });
    store.employmentContracts[0]!.salaryEncrypted = wrongKeySalaryCipher;
    const salaryErr = await collect(store, acme.id).catch((err: unknown) => err);
    expect(salaryErr).toBeInstanceOf(DataExportError);
    expect((salaryErr as Error).message).toBe(
      `Nie udało się odszyfrować pola w tabeli employment_contracts (wiersz ${seeded.contractId})`,
    );
    expect((salaryErr as Error).message).not.toContain(SECRET_SALARY);
    expect((salaryErr as Error).message).not.toContain(wrongKeySalaryCipher);
    expect((salaryErr as Error).message).not.toContain("staryKlucz99");

    // 3. Umowa: szyfrogram poprawny, ale treść JSON uszkodzona
    const brokenJsonPayload = `{"amount":"${SECRET_SALARY}"`;
    const brokenJsonCipher = encryptField(brokenJsonPayload, {
      organizationId: acme.id,
      recordId: seeded.contractId,
      field: "salary",
    });
    store.employmentContracts[0]!.salaryEncrypted = brokenJsonCipher;
    const jsonErr = await collect(store, acme.id).catch((err: unknown) => err);
    expect(jsonErr).toBeInstanceOf(DataExportError);
    expect((jsonErr as Error).message).toBe(
      `Nie udało się odszyfrować pola w tabeli employment_contracts (wiersz ${seeded.contractId})`,
    );
    expect((jsonErr as Error).message).not.toContain(SECRET_SALARY);
    expect((jsonErr as Error).message).not.toContain(brokenJsonCipher);

    // 4. Plik: błędny szyfrogram oraz niezgodny skrót SHA-256
    store.employmentContracts[0]!.salaryEncrypted = encryptField(
      JSON.stringify({ amount: SECRET_SALARY, currency: "PLN", period: "MONTH" }),
      { organizationId: acme.id, recordId: seeded.contractId, field: "salary" },
    );
    const fileErr = await collect(store, acme.id, { readFile: async () => wrongKeyFile }).catch((err: unknown) => err);
    expect(fileErr).toBeInstanceOf(DataExportError);
    expect((fileErr as Error).message).toBe(
      `Nie udało się odszyfrować pliku w tabeli employee_documents (wiersz ${seeded.docId})`,
    );
    expect((fileErr as Error).message).not.toContain("staryKlucz99");
    expect((fileErr as Error).message).not.toContain(seeded.storageKey);

    const validEncryptedFile = encryptBytes(SAMPLE_PDF, {
      organizationId: acme.id,
      recordId: documentRecordId(anna.employeeId, seeded.docId),
      field: "file",
    }).data;
    store.employeeDocuments[0]!.sha256 = "0".repeat(64);
    const shaErr = await collect(store, acme.id, { readFile: async () => validEncryptedFile }).catch(
      (err: unknown) => err,
    );
    expect(shaErr).toBeInstanceOf(DataExportError);
    expect((shaErr as Error).message).toBe(
      `Nie udało się odszyfrować pliku w tabeli employee_documents (wiersz ${seeded.docId})`,
    );

    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("po końcu dostępu oddaje dane bez nazwisk, a przy awarii Core przerywa próbę", async () => {
    const seeded = seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId);
    const failing = (status: number) => ({
      listProductDirectoryEmployees: () =>
        Promise.reject(new CoreApiError({ status, code: "X", message: "Odmowa", details: [], requestId: "r" })),
    });
    const res = await collect(store, acme.id, {
      core: failing(403),
      readFile: async (key) => filesByKey.get(key)!,
    });
    expect(res.tables.get("dane-pracownikow")).toEqual([
      expect.objectContaining({ employee: undefined, employeeId: anna.employeeId, pesel: TEST_PESEL }),
    ]);
    expect(res.files[0]?.path).toBe(`dokumenty/A/osoba-${anna.employeeId.slice(0, 8)}/kwestionariusz.pdf`);
    expect(res.tables.get("dokumenty")).toEqual([expect.objectContaining({ id: seeded.docId, fileIncluded: true })]);
    await expect(collect(store, acme.id, { core: failing(503) })).rejects.toThrow("Odmowa");
  });

  it("odbiera zlecenie z atrapy Core, wysyła archiwum i potwierdza część HiraHR", async () => {
    seedCompanyData(store, filesByKey, acme.id, anna, ewa.accountId);
    const { db } = createFakeDb(store);
    const { id } = fakeCore.requestDataExport(acme.id);
    await createHiraHRDataExports({
      db,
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

  it("zdarzenie organization.data_export.requested tylko budzi pętlę eksportu", async () => {
    const wakeSpy = vi.spyOn(dataExportsModule, "wakeDataExports").mockImplementation(() => {});
    const executed: string[] = [];
    const processed = new Set<string>();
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
          $executeRaw: async (query: TemplateStringsArray) => {
            executed.push(query.join("?"));
            return 0;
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
    const exportId = uuidv7();
    const event = organizationDataExportRequested.create({
      id: uuidv7(),
      source: "core",
      organizationId: acme.id,
      resourceType: "data_export",
      resourceId: exportId,
      resourceVersion: 1,
      data: { exportId },
    });
    expect(await consumer.handle(event)).toBe("processed");
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(executed).toEqual([]);
  });

  it("konfiguracja HIRAHR_DATA_EXPORTS_INTERVAL_MS ma domyślnie 5 minut i obsługuje 0 oraz błędne wartości", () => {
    delete process.env.HIRAHR_DATA_EXPORTS_INTERVAL_MS;
    expect(config.dataExportsIntervalMs).toBe(DEFAULT_DATA_EXPORTS_INTERVAL_MS);
    expect(config.dataExportsIntervalMs).toBe(300_000);

    process.env.HIRAHR_DATA_EXPORTS_INTERVAL_MS = "0";
    expect(config.dataExportsIntervalMs).toBe(0);

    process.env.HIRAHR_DATA_EXPORTS_INTERVAL_MS = "60000";
    expect(config.dataExportsIntervalMs).toBe(60_000);

    for (const invalid of ["abc", "-1", "12.5"]) {
      process.env.HIRAHR_DATA_EXPORTS_INTERVAL_MS = invalid;
      expect(config.dataExportsIntervalMs).toBe(0);
    }
  });
});
