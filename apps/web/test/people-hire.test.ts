/**
 * Zatrudnienie nowej osoby z HiraHR (K-06, ADR-0106): `POST /api/v1/people` zakłada pracownika w MonoriseCore przez
 * `createHrEmployee` (osobny token z zakresem `core:employees.sync`), na atrapie Core z trasami `hr/employees`.
 *
 * Firma Acme: Ewa — Kadry w zakresie całej firmy, Kasia — Kadry tylko w oddziale Kraków.
 */
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as peopleRoute from "@/app/api/v1/people/route";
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
import { invalidatePermissionCache } from "@/server/permissions";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.hire.test";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
type TestEnvelope = { data: any; meta: any; error: any };

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let ewa: CreatedEmployeeWithAccount;
let kasia: CreatedEmployeeWithAccount;
let hireRequests: { idempotencyKey: string | null; authorization: string | null }[] = [];

/** Przepuszcza żądania do atrapy Core i zapamiętuje nagłówki wywołań `hr/employees`. */
function recordingHireHeaders(inner: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/hr/employees")) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      hireRequests.push({
        idempotencyKey: headers.get("idempotency-key"),
        authorization: headers.get("authorization"),
      });
    }
    return inner(input, init);
  }) as typeof fetch;
}

async function hire(employee: CreatedEmployeeWithAccount, body: unknown) {
  const request = new NextRequest(`${API}/api/v1/people`, {
    method: "POST",
    headers: {
      host: "hira.localhost:3600",
      "content-type": "application/json",
      authorization: `Bearer ${await acme.signUserToken(employee.accountId, { audience: API })}`,
    },
    body: JSON.stringify(body),
  });
  const response = await peopleRoute.POST(request, { params: Promise.resolve({}) });
  return { status: response.status, body: (await response.json()) as TestEnvelope };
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

beforeEach(() => {
  fakeCore.reset();
  hireRequests = [];
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  const krakow = acme.addUnit({ name: "Oddział Kraków", type: "BRANCH" });
  const hrRole = acme.addRole({
    name: "Kadry",
    product: "hirahr",
    permissions: Object.values(HIRAHR_PERMISSIONS.keys),
  }).id;
  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  kasia = acme.addEmployee({ firstName: "Kasia", lastName: "Oddziałowa", products: ["hirahr"], unitIds: [krakow.id] });
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: kasia.accountId, roleId: hrRole, scope: { type: "UNIT", unitId: krakow.id } });

  vi.spyOn(globalThis, "fetch").mockImplementation(recordingHireHeaders(fakeCore.fetch as typeof fetch));
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

describe("zatrudnienie nowej osoby (K-06)", () => {
  it("kadry dla całej firmy zakładają pracownika w Core osobnym tokenem i z kluczem idempotencji", async () => {
    const response = await hire(ewa, { firstName: " Marta ", lastName: "Lis", jobTitle: "Magazynierka" });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const employeeId = response.body.data.employeeId as string;
    expect(response.body.data).toEqual({ employeeId, firstName: "Marta", lastName: "Lis" });

    // Pracownik jest w Core bez konta, z wpisem w dzienniku i zdarzeniem dla innych aplikacji
    expect(acme.data.employees.get(employeeId)).toMatchObject({
      firstName: "Marta",
      lastName: "Lis",
      jobTitle: "Magazynierka",
      workEmail: null,
      accountId: null,
      status: "ACTIVE",
    });
    expect(fakeCore.auditEntries()).toEqual([
      expect.objectContaining({ action: "employee.created", productKey: "hirahr", resourceId: employeeId }),
    ]);
    expect(fakeCore.publishedEvents()).toEqual([
      expect.objectContaining({ type: "organization.employee.created", resourceId: employeeId }),
    ]);
    expect(hireRequests).toHaveLength(1);
    expect(hireRequests[0]!.idempotencyKey).toBeTruthy();
    expect(hireRequests[0]!.authorization).toMatch(/^Bearer /);
  });

  it("kadry tylko dla oddziału nie mogą zatrudniać, a nieprawidłowe dane dają 422 bez wywołania Core", async () => {
    expect((await hire(kasia, { firstName: "Marta", lastName: "Lis" })).status).toBe(403);
    expect((await hire(ewa, { firstName: "", lastName: "Lis" })).status).toBe(422);
    expect((await hire(ewa, { firstName: "Marta", lastName: "Lis", extra: true })).status).toBe(422);
    expect(fakeCore.calls.createHrEmployee).toBe(0);
  });

  it("e-mail spoza zweryfikowanej domeny firmy daje 422, a zajęty w firmie 409, oba z polem workEmail", async () => {
    const outside = await hire(ewa, { firstName: "Marta", lastName: "Lis", workEmail: "marta@gmail.com" });
    expect(outside.status).toBe(422);
    expect(outside.body.error.details[0].field).toBe("workEmail");

    // Adres Ewy (konto w acme.test) jest już używany
    const taken = await hire(ewa, { firstName: "Marta", lastName: "Lis", workEmail: ewa.account.email });
    expect(taken.status).toBe(409);
    expect(taken.body.error.details[0].field).toBe("workEmail");
    expect(acme.data.employees.size).toBe(2);
  });

  it("niedostępny Core daje 503 i nikogo nie zakłada", async () => {
    fakeCore.failNext("createHrEmployee", { status: 503 });
    const response = await hire(ewa, { firstName: "Marta", lastName: "Lis" });
    expect(response.status).toBe(503);
    expect(acme.data.employees.size).toBe(2);
  });
});
