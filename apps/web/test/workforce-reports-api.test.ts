/**
 * Testy raportu kadrowego (`GET /api/v1/reports/workforce`) na prawdziwym handlerze Next.js i prawdziwym
 * PostgreSQL z RLS; Core zastępuje `createFakeCore`.
 *
 * Firma Acme (rok 2025):
 * - Ewa: Kadry w zakresie całej firmy (widzi wszystkie liczby i rodzaje nieobecności),
 * - Jan: Kierownik ograniczony do Magazynu (tylko Magazyn, suma dni nieobecności bez rodzajów),
 * - Ola: tylko `employees.read` w zakresie całej firmy (bez urlopów),
 * - Anna (Magazyn i Finanse): umowa bezterminowa, urlop na przełomie marca i kwietnia i zwolnienie lekarskie,
 * - Piotr (Finanse): bez ról, umowa terminowa,
 * - Zofia: dane usunięte w połowie 2025 roku (bez jednostek).
 */
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS, type ContractType, type LeaveType } from "@hirahr/contracts";
import { uuidv7, withUser } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as workforceRoute from "@/app/api/v1/reports/workforce/route";
import { invalidateCompanyCalendarCache } from "@/server/company-calendar";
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
} from "@/server/core-machine";
import { getDb } from "@/server/db";
import { todayInPoland } from "@/server/people-service";
import { invalidatePermissionCache } from "@/server/permissions";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.reports.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const YEAR = 2025;

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let magazynId: string;
let finanseId: string;
let ewa: CreatedEmployeeWithAccount;
let jan: CreatedEmployeeWithAccount;
let ola: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;
let piotr: CreatedEmployeeWithAccount;
let zofia: CreatedEmployeeWithAccount;

async function fetchReport(org: FakeOrganizationBuilder, viewer: CreatedEmployeeWithAccount, query: string) {
  const token = await org.signUserToken(viewer.accountId, { audience: API });
  const request = new NextRequest(`${API}/api/v1/reports/workforce${query}`, {
    headers: { host: "hira.localhost:3600", authorization: `Bearer ${token}` },
  });
  const response = await workforceRoute.GET(request, { params: Promise.resolve({}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
  return { status: response.status, body: (await response.json()) as { data: any; meta: any; error: any } };
}

const asEwa = () => ({ organizationId: acme.id, accountId: ewa.accountId });

async function addContract(
  person: CreatedEmployeeWithAccount,
  type: ContractType,
  startDate: string,
  endDate: string | null = null,
) {
  await withUser(getDb(), asEwa(), (tx) =>
    tx.employmentContract.create({
      data: {
        id: uuidv7(),
        organizationId: acme.id,
        employeeId: person.employeeId,
        type,
        startDate: new Date(`${startDate}T00:00:00.000Z`),
        endDate: endDate ? new Date(`${endDate}T00:00:00.000Z`) : null,
        ...(["PROBATION", "FIXED_TERM", "INDEFINITE"].includes(type) ? { fteNumerator: 1, fteDenominator: 1 } : {}),
        createdByAccountId: ewa.accountId,
      },
    }),
  );
}

async function addLeave(
  person: CreatedEmployeeWithAccount,
  type: LeaveType,
  startDate: string,
  endDate: string,
  workingDays: number,
) {
  await withUser(getDb(), asEwa(), (tx) =>
    tx.leaveRequest.create({
      data: {
        id: uuidv7(),
        organizationId: acme.id,
        employeeId: person.employeeId,
        type,
        startDate: new Date(`${startDate}T00:00:00.000Z`),
        endDate: new Date(`${endDate}T00:00:00.000Z`),
        workingDays,
        status: "APPROVED",
        requestedByAccountId: ewa.accountId,
        decidedByAccountId: ewa.accountId,
        decidedAt: new Date(`${startDate}T08:00:00.000Z`),
      },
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
        ],
      },
    ],
  });
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  delete process.env.HIRAHR_CORE_JWKS;
});

beforeEach(async () => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  invalidateCompanyCalendarCache();
  resetMachineCoreTokenCache();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  const magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM" });
  const finanse = acme.addUnit({ name: "Finanse", type: "TEAM" });
  magazynId = magazyn.id;
  finanseId = finanse.id;

  const keys = HIRAHR_PERMISSIONS.keys;
  const hrRole = acme.addRole({ name: "Kadry", product: "hirahr", permissions: Object.values(keys) }).id;
  const managerRole = acme.addRole({
    name: "Kierownik",
    product: "hirahr",
    permissions: [keys["employees.read"], keys["leave.approve"]],
  }).id;
  const readerRole = acme.addRole({
    name: "Podgląd",
    product: "hirahr",
    permissions: [keys["employees.read"]],
  }).id;

  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  jan = acme.addEmployee({ firstName: "Jan", lastName: "Kierownik", products: ["hirahr"], unitIds: [magazynId] });
  ola = acme.addEmployee({ firstName: "Ola", lastName: "Czytająca", products: ["hirahr"] });
  anna = acme.addEmployee({
    firstName: "Anna",
    lastName: "Nowak",
    products: ["hirahr"],
    unitIds: [magazynId, finanseId],
  });
  piotr = acme.addEmployee({ firstName: "Piotr", lastName: "Finansowy", products: ["hirahr"], unitIds: [finanseId] });
  zofia = acme.addEmployee({ firstName: "Zofia", lastName: "Dawna", products: ["hirahr"], status: "ANONYMIZED" });

  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: jan.accountId, roleId: managerRole, scope: { type: "UNIT", unitId: magazynId } });
  acme.assignRole({ accountId: ola.accountId, roleId: readerRole, scope: { type: "ORGANIZATION" } });

  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch);

  await addContract(anna, "INDEFINITE", "2024-01-01", null);
  await addContract(piotr, "FIXED_TERM", "2025-02-01", "2025-12-31");
  await addContract(zofia, "INDEFINITE", "2024-01-01", null);
  await getDb().personRemoval.create({
    data: {
      requestId: uuidv7(),
      organizationId: acme.id,
      employeeId: zofia.employeeId,
      createdAt: new Date("2025-06-15T09:00:00Z"),
    },
  });

  // Anna: urlop na przełomie marca i kwietnia (1 dzień w marcu, 2 w kwietniu) i zwolnienie w maju
  await addLeave(anna, "VACATION", "2025-03-31", "2025-04-02", 3);
  await addLeave(anna, "SICK", "2025-05-12", "2025-05-13", 2);
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

describe("raport kadrowy (GET /api/v1/reports/workforce)", () => {
  it("kadry całej firmy widzą wszystkie liczby, rodzaje nieobecności i uciętą umowę usuniętej osoby bez imion i ID", async () => {
    const { status, body } = await fetchReport(acme, ewa, `?year=${YEAR}`);
    expect(status).toBe(200);
    const report = body.data;
    expect(report.year).toBe(YEAR);
    expect(report.asOf).toBe("2025-12-31");
    expect(report.months).toHaveLength(12);
    // Zofia ma uciętą umowę w czerwcu (2025-06-15): maj = Anna+Piotr+Zofia (3), czerwiec = Anna+Piotr (2)
    expect(report.months[4]).toMatchObject({ month: "2025-05", headcount: 3, ended: 0, absenceDays: 2 });
    expect(report.months[5]).toMatchObject({ month: "2025-06", headcount: 2, ended: 1 });
    expect(report.months[2]).toMatchObject({ month: "2025-03", absenceDays: 1 });
    expect(report.months[3]).toMatchObject({ month: "2025-04", absenceDays: 2 });
    expect(report.totals.absenceDays).toBe(5);
    expect(report.totals.absenceDaysByType).toEqual([
      { type: "VACATION", days: 3 },
      { type: "SICK", days: 2 },
    ]);
    expect(report.byUnit).toEqual([
      { unitId: finanseId, count: 2 },
      { unitId: magazynId, count: 1 },
    ]);
    expect(report.withoutContract).toBe(3);

    const serialized = JSON.stringify(report);
    for (const person of [ewa, jan, ola, anna, piotr, zofia]) {
      expect(serialized).not.toContain(person.employeeId);
    }
    for (const name of ["Ewa", "Jan", "Ola", "Anna", "Piotr", "Zofia", "Kadrowa", "Nowak", "Dawna"]) {
      expect(serialized).not.toContain(name);
    }
  });

  it("kierownik ograniczony do Magazynu widzi tylko Magazyn i sumę nieobecności bez rodzajów", async () => {
    const { status, body } = await fetchReport(acme, jan, `?year=${YEAR}`);
    expect(status).toBe(200);
    const report = body.data;
    expect(report.months[11]).toMatchObject({ headcount: 1 });
    expect(report.byUnit).toEqual([{ unitId: magazynId, count: 1 }]);
    expect(report.withoutContract).toBe(1);
    expect(report.totals.absenceDays).toBe(5);
    expect(report.totals.absenceDaysByType).toBeNull();
    expect(report.months.every((month: { absenceDaysByType: unknown }) => month.absenceDaysByType === null)).toBe(true);
    expect(JSON.stringify(report)).not.toContain("SICK");
  });

  it("osoba z samym employees.read nie dostaje liczb nieobecności, a osoba bez ról dostaje 403", async () => {
    const reader = await fetchReport(acme, ola, `?year=${YEAR}`);
    expect(reader.status).toBe(200);
    expect(reader.body.data.totals.absenceDays).toBeNull();
    expect(reader.body.data.totals.absenceDaysByType).toBeNull();

    const denied = await fetchReport(acme, piotr, `?year=${YEAR}`);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("PERMISSION_DENIED");
  });

  it("odrzuca przyszły rok, rok sprzed 2000 i niepoprawne unitId oraz izoluje inne firmy", async () => {
    const nextYear = Number(todayInPoland().slice(0, 4)) + 1;
    const future = await fetchReport(acme, ewa, `?year=${nextYear}`);
    expect(future.status).toBe(422);
    expect(future.body.error.code).toBe("VALIDATION_FAILED");
    expect(future.body.error.details[0]?.message).toContain("przyszłego roku");

    expect((await fetchReport(acme, ewa, "?year=1999")).status).toBe(422);
    expect((await fetchReport(acme, ewa, `?year=${YEAR}&unitId=not-a-uuid`)).status).toBe(422);

    const globex = fakeCore.organization({ name: "Globex", domain: "globex.test" });
    globex.grantEntitlement("hirahr");
    const globexHr = globex.addEmployee({ firstName: "Celina", lastName: "Globexowa", products: ["hirahr"] });
    const globexRole = globex.addRole({
      name: "Kadry",
      product: "hirahr",
      permissions: Object.values(HIRAHR_PERMISSIONS.keys),
    }).id;
    globex.assignRole({ accountId: globexHr.accountId, roleId: globexRole, scope: { type: "ORGANIZATION" } });

    const other = await fetchReport(globex, globexHr, `?year=${YEAR}`);
    expect(other.status).toBe(200);
    expect(other.body.data.totals).toMatchObject({ started: 0, ended: 0, averageHeadcount: 0, absenceDays: 0 });
    expect(other.body.data.withoutContract).toBe(1);
  });
});
