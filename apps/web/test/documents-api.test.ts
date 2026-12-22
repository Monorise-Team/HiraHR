/**
 * Testy tras akt osobowych HiraHR (etap 3, ADR-0104) na prawdziwych handlerach Next.js,
 * prawdziwym PostgreSQL z wymuszonym RLS oraz prawdziwym magazynie S3 (lokalnie MinIO: `pnpm storage:up`).
 *
 * Firma Acme: Oddział Kraków > Magazyn oraz Finanse.
 * - Ewa: Kadry w zakresie całej firmy,
 * - Kasia: Kadry w zakresie oddziału Kraków (obejmuje poddrzewo Magazyn),
 * - Jan: Kierownik w Magazynie (`employees.read`, bez praw do dokumentów),
 * - Anna (Magazyn): Pracownik (samoobsługa: widzi tylko swoje dokumenty z `visibleToEmployee = true`, nie wgrywa),
 * - Piotr (Finanse): bez ról.
 */
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { withUser } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as documentContentRoute from "@/app/api/v1/documents/[documentId]/content/route";
import * as documentByIdRoute from "@/app/api/v1/documents/[documentId]/route";
import * as storageUsageRoute from "@/app/api/v1/documents/storage-usage/route";
import * as contractsRoute from "@/app/api/v1/people/[employeeId]/contracts/route";
import * as documentsRoute from "@/app/api/v1/people/[employeeId]/documents/route";
import * as documentsSummaryRoute from "@/app/api/v1/people/[employeeId]/documents-summary/route";
import { resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import { invalidateDirectoryCache } from "@/server/core-directory";
import {
  CORE_AUDIT_WRITE_SCOPE,
  CORE_DIRECTORY_READ_SCOPE,
  CORE_EVENTS_PUBLISH_SCOPE,
  CORE_EVENTS_READ_SCOPE,
  CORE_NOTIFICATIONS_SEND_SCOPE,
  CORE_PERMISSIONS_READ_SCOPE,
  CORE_PERMISSIONS_REGISTER_SCOPE,
  CORE_USAGE_REPORT_SCOPE,
} from "@/server/core-machine";
import { getDb } from "@/server/db";
import { buildDocumentStorageKey } from "@/server/document-helpers";
import { generateKeyEntry } from "@/server/field-encryption";
import { resetFileStorageClient } from "@/server/file-storage";
import { invalidatePermissionCache } from "@/server/permissions";
import { resetStorageLimitForTests } from "@/server/storage-limit";
import { runStorageUsageJobOnce } from "@/server/storage-usage-job";
import { createFakeCoreWithUnitsFetch } from "./helpers/fake-core-units";

const API = "http://hira.localhost:3600";
const BASE = `${API}/api/v1`;
const FAKE_CORE_URL = "http://core.documents.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";

const TEST_S3_ENDPOINT = process.env.HIRAHR_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9038";
const TEST_S3_REGION = process.env.HIRAHR_TEST_S3_REGION ?? "eu-central-1";
const TEST_S3_BUCKET = process.env.HIRAHR_TEST_S3_BUCKET ?? "hira-hr-documents-test";
const TEST_S3_ACCESS_KEY = process.env.HIRAHR_TEST_S3_ACCESS_KEY_ID ?? "hira_hr_storage";
const TEST_S3_SECRET_KEY = process.env.HIRAHR_TEST_S3_SECRET_ACCESS_KEY ?? "hira_hr_storage_local";

const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Title (Umowa o prace Anny Nowak) >>\nendobj\n%%EOF", "utf8");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
type TestEnvelope = { data: any; meta: any; error: any };

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

let testS3: S3Client;
let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let magazynId: string;
let finanseId: string;
let ewa: CreatedEmployeeWithAccount;
let kasia: CreatedEmployeeWithAccount;
let jan: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;
let piotr: CreatedEmployeeWithAccount;

async function tokenFor(employee: CreatedEmployeeWithAccount) {
  return acme.signUserToken(employee.accountId, { audience: API });
}

function callJson<P>(
  handler: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>,
  path: string,
  init: { method?: string; body?: unknown; token?: string; headers?: Record<string, string> } = {},
  params = {} as P,
) {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { host: "hira.localhost:3600", ...init.headers };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const request = new NextRequest(`${BASE}${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return handler(request, { params: Promise.resolve(params) }).then(async (response) => ({
    status: response.status,
    headers: response.headers,
    body:
      response.status === 204 || response.status === 304
        ? ({ data: null, meta: null, error: null } as TestEnvelope)
        : ((await response.json()) as TestEnvelope),
  }));
}

function callUpload(
  employeeId: string,
  options: {
    token: string;
    file: { bytes: Uint8Array; name: string; type?: string };
    category: string;
    title?: string;
    documentDate?: string;
    visibleToEmployee?: boolean;
    notes?: string;
  },
) {
  const formData = new FormData();
  const copy = new Uint8Array(options.file.bytes);
  formData.append(
    "file",
    new File([copy], options.file.name, { type: options.file.type ?? "application/octet-stream" }),
  );
  formData.append("category", options.category);
  if (options.title !== undefined) formData.append("title", options.title);
  if (options.documentDate !== undefined) formData.append("documentDate", options.documentDate);
  if (options.visibleToEmployee !== undefined) formData.append("visibleToEmployee", String(options.visibleToEmployee));
  if (options.notes !== undefined) formData.append("notes", options.notes);

  const request = new NextRequest(`${BASE}/people/${employeeId}/documents`, {
    method: "POST",
    headers: { host: "hira.localhost:3600", authorization: `Bearer ${options.token}` },
    body: formData,
  });
  return documentsRoute.POST(request, { params: Promise.resolve({ employeeId }) }).then(async (response) => ({
    status: response.status,
    headers: response.headers,
    body: (await response.json()) as TestEnvelope,
  }));
}

function callContent(documentId: string, options: { token: string; headers?: Record<string, string> }) {
  const request = new NextRequest(`${BASE}/documents/${documentId}/content`, {
    method: "GET",
    headers: { host: "hira.localhost:3600", authorization: `Bearer ${options.token}`, ...options.headers },
  });
  return documentContentRoute.GET(request, { params: Promise.resolve({ documentId }) });
}

async function ensureTestBucket(): Promise<void> {
  try {
    await testS3.send(new HeadBucketCommand({ Bucket: TEST_S3_BUCKET }));
  } catch {
    try {
      await testS3.send(new CreateBucketCommand({ Bucket: TEST_S3_BUCKET }));
    } catch (error) {
      const code = (error as { name?: string; Code?: string })?.name ?? (error as { Code?: string })?.Code;
      if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
        throw error;
      }
    }
  }
}

async function cleanupS3Prefix(organizationId: string): Promise<void> {
  const prefix = `documents/${organizationId}/`;
  let continuationToken: string | undefined;
  do {
    const listed = await testS3.send(
      new ListObjectsV2Command({
        Bucket: TEST_S3_BUCKET,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    for (const item of listed.Contents ?? []) {
      if (item.Key) {
        await testS3.send(new DeleteObjectCommand({ Bucket: TEST_S3_BUCKET, Key: item.Key }));
      }
    }
    continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (continuationToken);
}

async function objectExistsInS3(key: string): Promise<boolean> {
  try {
    await testS3.send(new HeadObjectCommand({ Bucket: TEST_S3_BUCKET, Key: key }));
    return true;
  } catch {
    return false;
  }
}

async function readRawObjectFromS3(key: string): Promise<Buffer> {
  const response = await testS3.send(new GetObjectCommand({ Bucket: TEST_S3_BUCKET, Key: key }));
  const bytes = await response.Body!.transformToByteArray();
  return Buffer.from(bytes);
}

beforeAll(async () => {
  testS3 = new S3Client({
    endpoint: TEST_S3_ENDPOINT,
    region: TEST_S3_REGION,
    forcePathStyle: true,
    credentials: { accessKeyId: TEST_S3_ACCESS_KEY, secretAccessKey: TEST_S3_SECRET_KEY },
  });
  await ensureTestBucket();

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
          CORE_USAGE_REPORT_SCOPE,
        ],
      },
    ],
  });
});

beforeEach(() => {
  process.env = {
    ...originalEnv,
    CORE_AUTH_URL: FAKE_CORE_URL,
    CORE_API_URL: FAKE_CORE_URL,
    HIRAHR_APP_URL: "http://hirahr.localhost:3600",
    HIRAHR_FIELD_ENCRYPTION_KEYS: generateKeyEntry("doc1"),
    HIRAHR_S3_ENDPOINT: TEST_S3_ENDPOINT,
    HIRAHR_S3_REGION: TEST_S3_REGION,
    HIRAHR_S3_BUCKET: TEST_S3_BUCKET,
    HIRAHR_S3_FORCE_PATH_STYLE: "true",
    HIRAHR_S3_ACCESS_KEY_ID: TEST_S3_ACCESS_KEY,
    HIRAHR_S3_SECRET_ACCESS_KEY: TEST_S3_SECRET_KEY,
  };
  delete process.env.HIRAHR_CORE_JWKS;
  delete process.env.HIRAHR_DOCUMENT_MAX_BYTES;

  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();
  resetStorageLimitForTests();
  resetFileStorageClient();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  const krakow = acme.addUnit({ name: "Oddział Kraków", type: "BRANCH" });
  const magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM", parentId: krakow.id });
  const finanse = acme.addUnit({ name: "Finanse", type: "TEAM" });
  magazynId = magazyn.id;
  finanseId = finanse.id;

  const keys = HIRAHR_PERMISSIONS.keys;
  const hrRole = acme.addRole({ name: "Kadry", product: "hirahr", permissions: Object.values(keys) }).id;
  const managerRole = acme.addRole({
    name: "Kierownik",
    product: "hirahr",
    permissions: [keys["employees.read"], keys["leave.request"], keys["leave.approve"]],
  }).id;
  const employeeRole = acme.addRole({ name: "Pracownik", product: "hirahr", permissions: [keys["leave.request"]] }).id;

  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  kasia = acme.addEmployee({ firstName: "Kasia", lastName: "Oddziałowa", products: ["hirahr"], unitIds: [krakow.id] });
  jan = acme.addEmployee({ firstName: "Jan", lastName: "Kierownik", products: ["hirahr"], unitIds: [magazynId] });
  anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: ["hirahr"], unitIds: [magazynId] });
  piotr = acme.addEmployee({ firstName: "Piotr", lastName: "Żółkiewski", products: ["hirahr"], unitIds: [finanseId] });

  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: kasia.accountId, roleId: hrRole, scope: { type: "UNIT", unitId: krakow.id } });
  acme.assignRole({ accountId: jan.accountId, roleId: managerRole, scope: { type: "UNIT", unitId: magazynId } });
  acme.assignRole({ accountId: anna.accountId, roleId: employeeRole, scope: { type: "ORGANIZATION" } });

  const coreFetch = createFakeCoreWithUnitsFetch(fakeCore);
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (rawUrl.startsWith(FAKE_CORE_URL)) {
      return coreFetch(input, init);
    }
    return originalFetch(input, init);
  });
});

afterEach(async () => {
  await withUser(getDb(), { organizationId: acme.id, accountId: ewa.accountId }, async (tx) => {
    await tx.employeeDocument.deleteMany({});
    await tx.documentOrganization.deleteMany({ where: { organizationId: acme.id } });
    await tx.employmentContract.deleteMany({});
  }).catch(() => undefined);
  await cleanupS3Prefix(acme.id).catch(() => undefined);
  process.env = { ...originalEnv };
  resetFileStorageClient();
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

afterAll(async () => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
  resetFileStorageClient();
  testS3.destroy();
  await getDb().$disconnect();
});

describe("akta osobowe: uprawnienia, szyfrowanie, dziennik i cykl życia dokumentu", () => {
  it("Ewa wgrywa PDF zaszyfrowany w MinIO, Kasia zarządza, Jan ma 403, Piotr ma 404, Anna widzi tylko udostępnione", async () => {
    // Ewa (Kadry, cała firma) dodaje dokument do części B (domyślnie widoczny) i do części D (domyślnie ukryty)
    const uploadB = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "umowa-o-prace.pdf", type: "application/pdf" },
      category: "B",
      title: "Umowa o pracę",
      documentDate: "2026-01-15",
      notes: "Podpisana",
    });
    expect(uploadB.status).toBe(201);
    const docB = uploadB.body.data;
    expect(docB).toMatchObject({
      employeeId: anna.employeeId,
      category: "B",
      title: "Umowa o pracę",
      fileName: "umowa-o-prace.pdf",
      contentType: "application/pdf",
      sizeBytes: SAMPLE_PDF.byteLength,
      documentDate: "2026-01-15",
      visibleToEmployee: true,
      notes: "Podpisana",
      uploadedBy: { accountId: ewa.accountId, name: "Ewa Kadrowa" },
      contentUrl: `/api/v1/documents/${docB.id}/content`,
      access: { canManage: true },
    });

    const uploadD = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "upomnienie.pdf", type: "application/pdf" },
      category: "D",
    });
    expect(uploadD.status).toBe(201);
    const docD = uploadD.body.data;
    expect(docD.title).toBe("upomnienie");
    expect(docD.visibleToEmployee).toBe(false);

    // Surowy obiekt w MinIO jest zaszyfrowany (nie zawiera jawnego %PDF ani treści)
    const storageKeyB = buildDocumentStorageKey({
      organizationId: acme.id,
      employeeId: anna.employeeId,
      documentId: docB.id,
    });
    expect(await objectExistsInS3(storageKeyB)).toBe(true);
    const rawS3 = await readRawObjectFromS3(storageKeyB);
    expect(rawS3.subarray(0, 4).toString("ascii")).toBe("HRB1");
    expect(rawS3.includes(Buffer.from("%PDF"))).toBe(false);
    expect(rawS3.includes(Buffer.from("Anny Nowak"))).toBe(false);

    // Kasia (Kadry dla oddziału Kraków -> obejmuje Magazyn) widzi oba dokumenty i może nimi zarządzać
    const kasiaList = await callJson(
      documentsRoute.GET,
      `/people/${anna.employeeId}/documents`,
      { token: await tokenFor(kasia) },
      { employeeId: anna.employeeId },
    );
    expect(kasiaList.status).toBe(200);
    expect(kasiaList.body.data).toHaveLength(2);
    expect(kasiaList.body.data[0].access).toEqual({ canManage: true });

    // Jan (Kierownik w Magazynie: widzi kartę przez employees.read, ale bez praw do dokumentów) -> 403
    const janList = await callJson(
      documentsRoute.GET,
      `/people/${anna.employeeId}/documents`,
      { token: await tokenFor(jan) },
      { employeeId: anna.employeeId },
    );
    expect(janList.status).toBe(403);
    expect(janList.body.error.code).toBe("PERMISSION_DENIED");

    // Piotr (Finanse, bez ról) -> 404 (404 przed 403 dla osób spoza zasięgu)
    const piotrList = await callJson(
      documentsRoute.GET,
      `/people/${anna.employeeId}/documents`,
      { token: await tokenFor(piotr) },
      { employeeId: anna.employeeId },
    );
    expect(piotrList.status).toBe(404);

    // Anna widzi wyłącznie dokument widoczny (część B), ukryty dokument D daje 404, nie może wgrywać (403)
    const annaList = await callJson(
      documentsRoute.GET,
      `/people/${anna.employeeId}/documents`,
      { token: await tokenFor(anna) },
      { employeeId: anna.employeeId },
    );
    expect(annaList.status).toBe(200);
    expect(annaList.body.data.map((d: { id: string }) => d.id)).toEqual([docB.id]);

    const annaHiddenDownload = await callContent(docD.id, { token: await tokenFor(anna) });
    expect(annaHiddenDownload.status).toBe(404);

    const annaUpload = await callUpload(anna.employeeId, {
      token: await tokenFor(anna),
      file: { bytes: SAMPLE_PDF, name: "wlasny.pdf", type: "application/pdf" },
      category: "B",
    });
    expect(annaUpload.status).toBe(403);

    // Pobranie przez Annę: oryginalne bajty, PDF otwierany w karcie bez `sandbox` (wtyczka PDF w Chromium),
    // `no-store` i bez skrótu w nagłówkach; każde otwarcie (także z If-None-Match) jest w dzienniku
    const download = await callContent(docB.id, { token: await tokenFor(anna) });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/pdf");
    expect(download.headers.get("x-content-type-options")).toBe("nosniff");
    expect(download.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(download.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(download.headers.get("content-security-policy")).not.toContain("sandbox");
    expect(download.headers.get("cache-control")).toBe("no-store");
    expect(download.headers.get("etag")).toBeNull();
    expect(download.headers.get("content-disposition")).toContain("inline;");
    const downloadedBytes = Buffer.from(await download.arrayBuffer());
    expect(downloadedBytes.equals(SAMPLE_PDF)).toBe(true);

    const again = await callContent(docB.id, {
      token: await tokenFor(anna),
      headers: { "if-none-match": "*" },
    });
    expect(again.status).toBe(200);

    // Kasia aktualizuje metadane dokumentu B, a następnie go usuwa (obiekt znika z MinIO)
    const updated = await callJson(
      documentByIdRoute.PATCH,
      `/documents/${docB.id}`,
      {
        method: "PATCH",
        token: await tokenFor(kasia),
        body: { title: "Umowa o pracę (aneks)", visibleToEmployee: false },
      },
      { documentId: docB.id },
    );
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ title: "Umowa o pracę (aneks)", visibleToEmployee: false });

    const deleted = await callJson(
      documentByIdRoute.DELETE,
      `/documents/${docB.id}`,
      { method: "DELETE", token: await tokenFor(kasia) },
      { documentId: docB.id },
    );
    expect(deleted.status).toBe(204);
    expect(await objectExistsInS3(storageKeyB)).toBe(false);

    // Dziennik akt zawiera wpisy UPLOAD (Ewa), dwa DOWNLOAD (Anna), UPDATE (Kasia) i DELETE (Kasia)
    const logs = await withUser(getDb(), { organizationId: acme.id, accountId: ewa.accountId }, (tx) =>
      tx.documentAccessLog.findMany({
        where: { documentId: docB.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { action: true, actorAccountId: true, documentTitle: true, category: true },
      }),
    );
    expect(logs).toEqual([
      { action: "UPLOAD", actorAccountId: ewa.accountId, documentTitle: "Umowa o pracę", category: "B" },
      { action: "DOWNLOAD", actorAccountId: anna.accountId, documentTitle: "Umowa o pracę", category: "B" },
      { action: "DOWNLOAD", actorAccountId: anna.accountId, documentTitle: "Umowa o pracę", category: "B" },
      { action: "UPDATE", actorAccountId: kasia.accountId, documentTitle: "Umowa o pracę (aneks)", category: "B" },
      { action: "DELETE", actorAccountId: kasia.accountId, documentTitle: "Umowa o pracę (aneks)", category: "B" },
    ]);
  });

  it("pilnuje limitu rozmiaru pliku (413), limitu miejsca firmy (409), nieobsługiwanego typu (422) i zużycia miejsca", async () => {
    // Nieobsługiwany typ pliku -> 422 VALIDATION_FAILED na polu file
    const badType = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: Buffer.from("<html><script>alert(1)</script></html>"), name: "strona.pdf" },
      category: "OTHER",
    });
    expect(badType.status).toBe(422);
    expect(badType.body.error.code).toBe("VALIDATION_FAILED");
    expect(badType.body.error.details[0]?.field).toBe("file");

    // Za duży plik -> 413 PAYLOAD_TOO_LARGE
    process.env.HIRAHR_DOCUMENT_MAX_BYTES = "32";
    const tooLarge = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "za-duzy.pdf" },
      category: "B",
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(tooLarge.body.error.message).toContain("Plik jest większy niż");

    // Limit miejsca firmy -> 409 STORAGE_QUOTA_EXCEEDED
    process.env.HIRAHR_DOCUMENT_MAX_BYTES = "1024";
    fakeCore.setStorageLimit(acme.id, SAMPLE_PDF.byteLength + 10);
    const first = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "pierwszy.pdf" },
      category: "B",
    });
    expect(first.status).toBe(201);

    const overQuota = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "drugi.pdf" },
      category: "B",
    });
    expect(overQuota.status).toBe(409);
    expect(overQuota.body.error.code).toBe("STORAGE_QUOTA_EXCEEDED");

    // Zużycie miejsca firmy widzą osoby z documents.manage w dowolnym zakresie (Kasia), a nie Anna
    const kasiaUsage = await callJson(storageUsageRoute.GET, "/documents/storage-usage", {
      token: await tokenFor(kasia),
    });
    expect(kasiaUsage.status).toBe(200);
    expect(kasiaUsage.body.data).toMatchObject({
      usedBytes: SAMPLE_PDF.byteLength,
      quotaBytes: SAMPLE_PDF.byteLength + 10,
      maxFileBytes: 1024,
      state: "WARNING",
    });

    const annaUsage = await callJson(storageUsageRoute.GET, "/documents/storage-usage", {
      token: await tokenFor(anna),
    });
    expect(annaUsage.status).toBe(403);
  });

  it("wylicza termin przechowywania w podsumowaniu akt (umowa zakończona 2025-06-30 -> do 2035-12-31)", async () => {
    const contract = await callJson(
      contractsRoute.POST,
      `/people/${anna.employeeId}/contracts`,
      {
        method: "POST",
        token: await tokenFor(ewa),
        body: { type: "FIXED_TERM", startDate: "2024-01-01", endDate: "2025-06-30", fte: "1/1" },
      },
      { employeeId: anna.employeeId },
    );
    expect(contract.status).toBe(201);

    const summary = await callJson(
      documentsSummaryRoute.GET,
      `/people/${anna.employeeId}/documents-summary`,
      { token: await tokenFor(ewa) },
      { employeeId: anna.employeeId },
    );
    expect(summary.status).toBe(200);
    expect(summary.body.data).toMatchObject({
      employeeId: anna.employeeId,
      retention: {
        until: "2035-12-31",
        reason: "ENDED",
        employmentEndDate: "2025-06-30",
        expired: false,
      },
      counts: { A: 0, B: 0, C: 0, D: 0, E: 0, OTHER: 0 },
      access: { canManage: true, canUpload: true },
    });
  });
  it("rola tylko do odczytu widzi i pobiera wszystkie dokumenty w zasięgu, ale nie dodaje; zakres liczony dla osoby", async () => {
    const keys = HIRAHR_PERMISSIONS.keys;
    const readerRole = acme.addRole({
      name: "Podgląd akt",
      product: "hirahr",
      permissions: [keys["documents.read"]],
    }).id;
    const marta = acme.addEmployee({
      firstName: "Marta",
      lastName: "Czytelna",
      products: ["hirahr"],
      unitIds: [finanseId],
    });
    acme.assignRole({ accountId: marta.accountId, roleId: readerRole, scope: { type: "UNIT", unitId: magazynId } });

    const hidden = await callUpload(anna.employeeId, {
      token: await tokenFor(ewa),
      file: { bytes: SAMPLE_PDF, name: "upomnienie.pdf", type: "application/pdf" },
      category: "D",
      title: "Upomnienie",
    });
    expect(hidden.status).toBe(201);
    expect(hidden.body.data.visibleToEmployee).toBe(false);

    const list = await callJson(
      documentsRoute.GET,
      `/people/${anna.employeeId}/documents`,
      { token: await tokenFor(marta) },
      { employeeId: anna.employeeId },
    );
    expect(list.status).toBe(200);
    expect(list.body.data.map((item: { title: string }) => item.title)).toEqual(["Upomnienie"]);
    expect((await callContent(hidden.body.data.id, { token: await tokenFor(marta) })).status).toBe(200);
    const upload = await callUpload(anna.employeeId, {
      token: await tokenFor(marta),
      file: { bytes: SAMPLE_PDF, name: "x.pdf", type: "application/pdf" },
      category: "B",
      title: "Próba",
    });
    expect(upload.status).toBe(403);

    // Na własnym profilu Marty (Finanse, poza jej zakresem akt) serwer mówi canRead = false
    const own = await callJson(
      documentsSummaryRoute.GET,
      `/people/${marta.employeeId}/documents-summary`,
      { token: await tokenFor(marta) },
      { employeeId: marta.employeeId },
    );
    expect(own.body.data.access).toEqual({ canRead: false, canManage: false, canUpload: false });
    const annaSummary = await callJson(
      documentsSummaryRoute.GET,
      `/people/${anna.employeeId}/documents-summary`,
      { token: await tokenFor(anna) },
      { employeeId: anna.employeeId },
    );
    expect(annaSummary.body.data.access.canRead).toBe(false);
    expect(annaSummary.body.data.counts.D).toBe(0);
  });

  it("przy dwóch równoczesnych dodaniach ponad limit miejsca jedno przechodzi, drugie dostaje 409 i nie zostawia pliku", async () => {
    fakeCore.setStorageLimit(acme.id, Math.floor(SAMPLE_PDF.length * 1.5));
    const token = await tokenFor(ewa);
    const results = await Promise.all(
      ["a.pdf", "b.pdf"].map((name) =>
        callUpload(anna.employeeId, {
          token,
          file: { bytes: SAMPLE_PDF, name, type: "application/pdf" },
          category: "B",
          title: name,
        }),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    const listed = await testS3.send(
      new ListObjectsV2Command({ Bucket: TEST_S3_BUCKET, Prefix: `documents/${acme.id}/` }),
    );
    expect(listed.Contents ?? []).toHaveLength(1);
  });

  it("liczy pliki innych aplikacji firmy, zgłasza Core swoją sumę i przyjmuje dokumenty przy awarii Core", async () => {
    const GB = 1024 ** 3;
    fakeCore.setProductUsage(acme.id, "kivotasks", 10 * GB - SAMPLE_PDF.byteLength);
    const token = await tokenFor(ewa);
    const upload = (name: string) =>
      callUpload(anna.employeeId, { token, file: { bytes: SAMPLE_PDF, name }, category: "B" });

    const accepted = await upload("miesci-sie.pdf");
    expect(accepted.status).toBe(201);
    const rejected = await upload("za-duzo.pdf");
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.message).toBe(
      "Firma wykorzystała miejsce na pliki (10 GB). Usuń niepotrzebne pliki albo poproś Ownera o więcej miejsca.",
    );

    // Przeliczenie raz na dobę bierze firmę z `document_organizations`
    await runStorageUsageJobOnce({ organizationIds: [acme.id] });
    expect(fakeCore.productUsage(acme.id, "hirahr")).toBe(SAMPLE_PDF.byteLength);

    // Usunięcie dokumentu zgłasza zwolnione miejsce bez czekania na przeliczenie
    resetStorageLimitForTests();
    const documentId = accepted.body.data.id as string;
    const deleted = await callJson(
      documentByIdRoute.DELETE,
      `/documents/${documentId}`,
      { method: "DELETE", token },
      { documentId },
    );
    expect(deleted.status).toBe(204);
    await vi.waitFor(() => expect(fakeCore.productUsage(acme.id, "hirahr")).toBe(0));

    // Core nie odpowiada: ważniejsze jest, żeby praca nie stanęła
    resetStorageLimitForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeCore.setStorageLimit(acme.id, 1);
    fakeCore.failNext("reportProductUsage", { networkError: true });
    expect((await upload("awaria-core.pdf")).status).toBe(201);
  });

  it("plik podmieniony w magazynie (szyfrogram innej osoby) daje 500 bez wpisu w dzienniku, a inna firma dostaje 404", async () => {
    const token = await tokenFor(ewa);
    const annaDoc = await callUpload(anna.employeeId, {
      token,
      file: { bytes: SAMPLE_PDF, name: "anna.pdf", type: "application/pdf" },
      category: "B",
      title: "Dokument Anny",
    });
    const piotrDoc = await callUpload(piotr.employeeId, {
      token,
      file: { bytes: SAMPLE_PDF, name: "piotr.pdf", type: "application/pdf" },
      category: "B",
      title: "Dokument Piotra",
    });
    expect([annaDoc.status, piotrDoc.status]).toEqual([201, 201]);
    const annaKey = buildDocumentStorageKey({
      organizationId: acme.id,
      employeeId: anna.employeeId,
      documentId: annaDoc.body.data.id,
    });
    const piotrKey = buildDocumentStorageKey({
      organizationId: acme.id,
      employeeId: piotr.employeeId,
      documentId: piotrDoc.body.data.id,
    });
    // Szyfrogram jest związany z osobą i dokumentem (AAD), więc cudzy plik pod kluczem Anny się nie odszyfruje
    await testS3.send(
      new PutObjectCommand({ Bucket: TEST_S3_BUCKET, Key: annaKey, Body: await readRawObjectFromS3(piotrKey) }),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const tampered = await callContent(annaDoc.body.data.id, { token });
    expect(tampered.status).toBe(500);
    const downloads = await withUser(getDb(), { organizationId: acme.id, accountId: ewa.accountId }, (tx) =>
      tx.documentAccessLog.count({ where: { documentId: annaDoc.body.data.id, action: "DOWNLOAD" } }),
    );
    expect(downloads).toBe(0);

    const globex = fakeCore.organization({ name: "Globex", domain: "globex.test" });
    globex.grantEntitlement("hirahr");
    const globexRole = globex.addRole({
      name: "Kadry",
      product: "hirahr",
      permissions: Object.values(HIRAHR_PERMISSIONS.keys),
    }).id;
    const celina = globex.addEmployee({ firstName: "Celina", lastName: "Obca", products: ["hirahr"] });
    globex.assignRole({ accountId: celina.accountId, roleId: globexRole, scope: { type: "ORGANIZATION" } });
    const foreignToken = await globex.signUserToken(celina.accountId, { audience: API });
    expect((await callContent(piotrDoc.body.data.id, { token: foreignToken })).status).toBe(404);
  });
});
