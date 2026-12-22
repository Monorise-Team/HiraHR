/**
 * Zmiana nazwy stanowiska w HiraHR (K-06, ADR-0106): `PATCH /api/v1/positions/{positionId}` z nową nazwą wysyła do
 * MonoriseCore (`updateHrEmployee`) nowe stanowisko osób z bieżącą umową na tym stanowisku. Opis i archiwizacja
 * niczego w Core nie zmieniają. Atrapa Core z trasami `hr/employees`, umowy na prawdziwej bazie (RLS).
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { uuidv7, withOrganizationSystem } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as positionRoute from "@/app/api/v1/positions/[positionId]/route";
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
import { invalidatePermissionCache } from "@/server/permissions";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.position-rename.test";
const FULL_TIME = { "1": 480, "2": 480, "3": 480, "4": 480, "5": 480, "6": 0, "7": 0 };

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let ewa: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;
let piotr: CreatedEmployeeWithAccount;
let positionId: string;
const organizations: string[] = [];

async function patchPosition(body: unknown) {
  const request = new NextRequest(`${API}/api/v1/positions/${positionId}`, {
    method: "PATCH",
    headers: {
      host: "hira.localhost:3600",
      "content-type": "application/json",
      authorization: `Bearer ${await acme.signUserToken(ewa.accountId, { audience: API })}`,
    },
    body: JSON.stringify(body),
  });
  const response = await positionRoute.PATCH(request, { params: Promise.resolve({ positionId }) });
  return { status: response.status, body: (await response.json()) as { data: { name: string } | null } };
}

beforeAll(async () => {
  fakeCore = await createFakeCore({
    issuer: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
    products: [
      {
        key: "hirahr",
        clientId: "hirahr-web",
        clientSecret: "sekret-klienta-tylko-do-testow",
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
  delete process.env.HIRAHR_CORE_JWKS;
});

beforeEach(async () => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  organizations.push(acme.id);
  const hrRole = acme.addRole({
    name: "Kadry",
    product: "hirahr",
    permissions: Object.values(HIRAHR_PERMISSIONS.keys),
  }).id;
  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", jobTitle: "Magazynier", workSchedule: FULL_TIME });
  piotr = acme.addEmployee({ firstName: "Piotr", lastName: "Były", jobTitle: "Magazynier", status: "FORMER" });

  positionId = uuidv7();
  await withOrganizationSystem(getDb(), acme.id, async (tx) => {
    await tx.position.create({ data: { id: positionId, organizationId: acme.id, name: "Magazynier" } });
    const contract = (employeeId: string, startDate: string, endDate: string | null) =>
      tx.employmentContract.create({
        data: {
          id: uuidv7(),
          organizationId: acme.id,
          employeeId,
          type: "INDEFINITE",
          startDate: new Date(`${startDate}T00:00:00.000Z`),
          endDate: endDate ? new Date(`${endDate}T00:00:00.000Z`) : null,
          fteNumerator: 1,
          fteDenominator: 1,
          positionId,
          createdByAccountId: ewa.accountId,
        },
      });
    await contract(anna.employeeId, "2025-01-01", null);
    await contract(piotr.employeeId, "2024-01-01", "2025-06-30");
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch as typeof fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

afterAll(async () => {
  // Stanowisk się nie usuwa (tylko archiwizuje); każda firma w teście ma nowy identyfikator
  for (const organizationId of organizations) {
    await withOrganizationSystem(getDb(), organizationId, async (tx) => {
      await tx.coreEmployeeSync.deleteMany({});
      await tx.employmentContract.deleteMany({});
    });
  }
});

describe("zmiana nazwy stanowiska w Core (K-06)", () => {
  it("nowa nazwa trafia do Core jako stanowisko osoby z bieżącą umową, a osoby z zakończoną umową zostają", async () => {
    const response = await patchPosition({ name: "Starszy magazynier" });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data?.name).toBe("Starszy magazynier");

    expect(acme.data.employees.get(anna.employeeId)?.jobTitle).toBe("Starszy magazynier");
    expect(acme.data.employees.get(piotr.employeeId)?.jobTitle).toBe("Magazynier");
    expect(fakeCore.publishedEvents()).toEqual([
      expect.objectContaining({
        type: "organization.employee.updated",
        resourceId: anna.employeeId,
        data: { status: "ACTIVE", changed: ["jobTitle"] },
      }),
    ]);
    expect(fakeCore.auditEntries()).toEqual([
      expect.objectContaining({ action: "employee.updated", resourceId: anna.employeeId }),
    ]);

    // Umowa bez końca i bez aneksu: po wysyłce zadanie znika
    const jobs = await withOrganizationSystem(getDb(), acme.id, (tx) => tx.coreEmployeeSync.findMany({}));
    expect(jobs).toEqual([]);
  });

  it("opis, archiwizacja i ta sama nazwa niczego w Core nie zmieniają", async () => {
    expect((await patchPosition({ description: "Przyjmowanie i wydawanie towaru" })).status).toBe(200);
    expect((await patchPosition({ name: "Magazynier" })).status).toBe(200);
    expect((await patchPosition({ archived: true })).status).toBe(200);
    expect(fakeCore.calls.updateHrEmployee).toBe(0);
    expect(acme.data.employees.get(anna.employeeId)?.jobTitle).toBe("Magazynier");
  });

  it("gdy Core nie odpowiada, nazwa i tak się zmienia, a zadanie czeka na kolejną próbę", async () => {
    fakeCore.failNext("updateHrEmployee", { status: 503 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await patchPosition({ name: "Magazynier zmianowy" });
    expect(response.status).toBe(200);
    expect(acme.data.employees.get(anna.employeeId)?.jobTitle).toBe("Magazynier");

    const jobs = await withOrganizationSystem(getDb(), acme.id, (tx) => tx.coreEmployeeSync.findMany({}));
    expect(jobs).toEqual([expect.objectContaining({ employeeId: anna.employeeId, attempts: 1 })]);
  });
});
