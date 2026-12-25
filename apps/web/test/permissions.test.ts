/**
 * Testy uprawnień HiraHR z migawki Core, ról (Kierownik, Kadry, Gość, Owner), zakresów (ORGANIZATION,
 * UNIT z poddrzewem, RESOURCE), danych wrażliwych tylko w zakresie całej firmy (ADR-0104) oraz odświeżania pamięci podręcznej po `authz_rev`
 * bez bazy PostgreSQL i bez gniazd TCP (atrapa `createFakeCore` podpięta pod `globalThis.fetch`).
 */
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiFailure, route } from "@/server/api";
import type { Caller } from "@/server/auth";
import { resetMachineCoreTokenCache } from "@/server/core";
import {
  CORE_AUDIT_WRITE_SCOPE,
  CORE_DIRECTORY_READ_SCOPE,
  CORE_EVENTS_PUBLISH_SCOPE,
  CORE_EVENTS_READ_SCOPE,
  CORE_NOTIFICATIONS_SEND_SCOPE,
  CORE_PERMISSIONS_READ_SCOPE,
  CORE_PERMISSIONS_REGISTER_SCOPE,
} from "@/server/core-machine";
import {
  assertOrganizationWidePermission,
  assertPermission,
  assertPermissionScope,
  getUserCapabilities,
  invalidatePermissionCache,
  PRODUCT_ACCESS_REQUIRED_MESSAGE,
} from "@/server/permissions";

const FAKE_CORE_URL = "http://core.local.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";

function makeCaller(organizationId: string, accountId: string, employeeId: string, authzRevision = 0): Caller {
  return {
    organizationId,
    accountId,
    employeeId,
    session: null,
    token: null,
    context: {
      accountId,
      organizationId,
      employeeId,
      sessionId: "sesja-test",
      authzRevision,
      methods: [],
      mfa: false,
      clientId: CLIENT_ID,
      scopes: ["openid"],
      expiresAt: new Date(Date.now() + 60_000),
    },
  };
}

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let unitKrakowId: string;
let unitMagazynId: string;
let memberRoleId: string;
let adminRoleId: string;
let guestRoleId: string;
let snapshotFault: "none" | "server-error" | "network-error" = "none";

async function coreFetchAdapter(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const url = new URL(rawUrl);

  if (url.pathname === "/core/v1/products/hirahr/permission-snapshot") {
    if (snapshotFault === "network-error") {
      throw new TypeError("connect ECONNREFUSED");
    }
    if (snapshotFault === "server-error") {
      return new Response(
        JSON.stringify({
          data: null,
          meta: { requestId: "req_500" },
          error: { code: "INTERNAL_ERROR", message: "Core failure", details: [] },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
  }

  return fakeCore.fetch(input, init);
}

beforeEach(async () => {
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  snapshotFault = "none";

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

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");

  const krakow = acme.addUnit({ name: "Oddział Kraków", type: "BRANCH" });
  const magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM", parentId: krakow.id });
  unitKrakowId = krakow.id;
  unitMagazynId = magazyn.id;

  memberRoleId = acme.addRole({
    name: "Kierownik",
    product: "hirahr",
    permissions: [HIRAHR_PERMISSIONS.keys["employees.read"], HIRAHR_PERMISSIONS.keys["employees.update"]],
  }).id;
  adminRoleId = acme.addRole({
    name: "Kadry",
    product: "hirahr",
    permissions: [
      HIRAHR_PERMISSIONS.keys["employees.read"],
      HIRAHR_PERMISSIONS.keys["employees.update"],
      HIRAHR_PERMISSIONS.keys["leave.manage"],
      HIRAHR_PERMISSIONS.keys["settings.manage"],
    ],
  }).id;
  guestRoleId = acme.addRole({
    name: "Gość",
    product: "hirahr",
    permissions: [HIRAHR_PERMISSIONS.keys["employees.read"]],
  }).id;

  invalidatePermissionCache();
  resetMachineCoreTokenCache();
  vi.spyOn(globalThis, "fetch").mockImplementation(coreFetchAdapter as typeof fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("uprawnienia HiraHR z migawki MonoriseCore i pamięć podręczna", () => {
  it("odmawia dostępu (403 PRODUCT_ACCESS_REQUIRED), gdy migawka nie zawiera produktu hirahr, nawet dla Ownera", async () => {
    const noPlanOrg = fakeCore.organization({ name: "BezPlanu", domain: "bezplanu.test" });
    const owner = noPlanOrg.addEmployee({ firstName: "Anna", lastName: "Nowak", isOwner: true });

    const caller = makeCaller(noPlanOrg.id, owner.accountId, owner.employeeId);
    const error = await assertPermission(caller, HIRAHR_PERMISSIONS.keys["employees.read"]).catch((e) => e);
    expect(error).toBeInstanceOf(ApiFailure);
    expect((error as ApiFailure).status).toBe(403);
    expect((error as ApiFailure).code).toBe("PRODUCT_ACCESS_REQUIRED");
    expect((error as ApiFailure).message).toBe(PRODUCT_ACCESS_REQUIRED_MESSAGE);

    expect(await getUserCapabilities(caller)).toEqual({
      hasProductAccess: false,
      readEmployees: false,
      updateEmployees: false,
      hireEmployees: false,
      readSensitive: false,
      updateSensitive: false,
      requestLeave: false,
      approveLeave: false,
      manageLeave: false,
      readDocuments: false,
      manageDocuments: false,
      manageSettings: false,
      exportTimesheets: false,
      manageLaborCosts: false,
    });
  });

  it("Kierownik ma employees.read i employees.update, a nie ma leave.manage ani settings.manage", async () => {
    const anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: ["hirahr"] });
    acme.assignRole({
      accountId: anna.accountId,
      roleId: memberRoleId,
      scope: { type: "UNIT", unitId: unitMagazynId },
    });

    const caller = makeCaller(acme.id, anna.accountId, anna.employeeId);
    await expect(assertPermission(caller, HIRAHR_PERMISSIONS.keys["employees.read"])).resolves.toBeDefined();
    await expect(assertPermission(caller, HIRAHR_PERMISSIONS.keys["employees.update"])).resolves.toBeDefined();
    expect(await getUserCapabilities(caller)).toEqual({
      hasProductAccess: true,
      readEmployees: true,
      updateEmployees: true,
      hireEmployees: false,
      readSensitive: false,
      updateSensitive: false,
      requestLeave: false,
      approveLeave: false,
      manageLeave: false,
      readDocuments: false,
      manageDocuments: false,
      manageSettings: false,
      exportTimesheets: false,
      manageLaborCosts: false,
    });

    const teamsError = await assertPermissionScope(caller, HIRAHR_PERMISSIONS.keys["leave.manage"]).catch((e) => e);
    expect(teamsError).toBeInstanceOf(ApiFailure);
    expect((teamsError as ApiFailure).status).toBe(403);
    expect((teamsError as ApiFailure).code).toBe("PERMISSION_DENIED");

    // Wszystkie wywołania korzystały z jednej migawki w cache i jednego tokenu maszynowego
    expect(fakeCore.calls.permissionSnapshot).toBe(1);
    expect(fakeCore.calls.token).toBe(1);
  });

  it("Gość w zakresie RESOURCE ma wyłącznie employees.read z resourceIds, a Kadry w UNIT obejmują poddrzewo", async () => {
    const gosc = acme.addEmployee({ firstName: "Jan", lastName: "Kowalski", products: ["hirahr"] });
    acme.assignRole({
      accountId: gosc.accountId,
      roleId: guestRoleId,
      scope: { type: "RESOURCE", resourceId: "project-przeprowadzka" },
    });

    const guestCaller = makeCaller(acme.id, gosc.accountId, gosc.employeeId);
    expect(await assertPermissionScope(guestCaller, HIRAHR_PERMISSIONS.keys["employees.read"])).toEqual({
      type: "LIMITED",
      unitIds: [],
      resourceIds: ["project-przeprowadzka"],
    });
    await expect(assertPermission(guestCaller, HIRAHR_PERMISSIONS.keys["employees.update"])).rejects.toMatchObject({
      status: 403,
      code: "PERMISSION_DENIED",
    });

    const admin = acme.addEmployee({ firstName: "Ewa", lastName: "Kowalczyk", products: ["hirahr"] });
    acme.assignRole({
      accountId: admin.accountId,
      roleId: adminRoleId,
      scope: { type: "UNIT", unitId: unitKrakowId },
    });

    const adminCaller = makeCaller(acme.id, admin.accountId, admin.employeeId);
    const scope = await assertPermissionScope(adminCaller, HIRAHR_PERMISSIONS.keys["leave.manage"]);
    expect(scope.type).toBe("LIMITED");
    if (scope.type === "LIMITED") {
      expect(scope.unitIds).toEqual(expect.arrayContaining([unitKrakowId, unitMagazynId]));
    }
    expect(await getUserCapabilities(adminCaller)).toEqual({
      hasProductAccess: true,
      readEmployees: true,
      updateEmployees: true,
      hireEmployees: false,
      readSensitive: false,
      updateSensitive: false,
      requestLeave: false,
      approveLeave: false,
      manageLeave: true,
      readDocuments: false,
      manageDocuments: false,
      manageSettings: true,
      exportTimesheets: false,
      manageLaborCosts: false,
    });

    const owner = acme.addEmployee({ firstName: "Ola", lastName: "Właścicielka", isOwner: true });
    const ownerCaller = makeCaller(acme.id, owner.accountId, owner.employeeId);
    expect(await assertPermissionScope(ownerCaller, HIRAHR_PERMISSIONS.keys["settings.manage"])).toEqual({
      type: "ORGANIZATION",
    });
  });

  it("natychmiast odświeża migawkę w pamięci podręcznej, gdy rośnie authz_rev w tokenie", async () => {
    const anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: [] });

    await expect(
      assertPermission(
        makeCaller(acme.id, anna.accountId, anna.employeeId, 0),
        HIRAHR_PERMISSIONS.keys["employees.read"],
      ),
    ).rejects.toMatchObject({ status: 403, code: "PRODUCT_ACCESS_REQUIRED" });
    expect(fakeCore.calls.permissionSnapshot).toBe(1);

    // Owner włącza HiraHR i nadaje rolę Kierownik (authz_rev rośnie do 1)
    acme.grantAppAccess(anna.accountId, "hirahr");
    acme.assignRole({ accountId: anna.accountId, roleId: memberRoleId, scope: { type: "ORGANIZATION" } });
    const nextRev = acme.bumpAuthzRevision(anna.accountId);
    expect(nextRev).toBe(1);

    // Stary token (authz_rev = 0) nadal dostaje wynik z cache
    await expect(
      assertPermission(
        makeCaller(acme.id, anna.accountId, anna.employeeId, 0),
        HIRAHR_PERMISSIONS.keys["employees.read"],
      ),
    ).rejects.toMatchObject({ status: 403, code: "PRODUCT_ACCESS_REQUIRED" });
    expect(fakeCore.calls.permissionSnapshot).toBe(1);

    // Nowy token (authz_rev = 1) od razu odświeża migawkę bez czekania 5 minut
    await expect(
      assertPermission(
        makeCaller(acme.id, anna.accountId, anna.employeeId, nextRev),
        HIRAHR_PERMISSIONS.keys["employees.read"],
      ),
    ).resolves.toBeDefined();
    expect(fakeCore.calls.permissionSnapshot).toBe(2);
  });

  it("zwraca 503 przez route(), gdy Core API jest niedostępne lub zwraca 500", async () => {
    const anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: ["hirahr"] });
    const handler = route(async () => {
      await assertPermission(
        makeCaller(acme.id, anna.accountId, anna.employeeId),
        HIRAHR_PERMISSIONS.keys["employees.read"],
      );
      return { ok: true };
    });

    snapshotFault = "server-error";
    const req1 = new NextRequest("http://hira.localhost:3600/api/v1/me");
    const res1 = await handler(req1, { params: Promise.resolve({}) });
    expect(res1.status).toBe(503);

    snapshotFault = "network-error";
    const req2 = new NextRequest("http://hira.localhost:3600/api/v1/me");
    const res2 = await handler(req2, { params: Promise.resolve({}) });
    expect(res2.status).toBe(503);
  });
});

describe("dane wrażliwe HiraHR tylko w zakresie całej firmy (ADR-0104)", () => {
  function addSensitiveRole() {
    return acme.addRole({
      name: "Kadry z danymi wrażliwymi",
      product: "hirahr",
      permissions: [
        HIRAHR_PERMISSIONS.keys["employees.read"],
        HIRAHR_PERMISSIONS.keys["sensitive.read"],
        HIRAHR_PERMISSIONS.keys["sensitive.update"],
      ],
    }).id;
  }

  it("daje dostęp do danych wrażliwych przy przypisaniu roli w zakresie całej firmy", async () => {
    const roleId = addSensitiveRole();
    const ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
    acme.assignRole({ accountId: ewa.accountId, roleId, scope: { type: "ORGANIZATION" } });
    const caller = makeCaller(acme.id, ewa.accountId, ewa.employeeId);

    const capabilities = await getUserCapabilities(caller);
    expect(capabilities.readSensitive).toBe(true);
    expect(capabilities.updateSensitive).toBe(true);
    await expect(
      assertOrganizationWidePermission(caller, HIRAHR_PERMISSIONS.keys["sensitive.read"]),
    ).resolves.toBeDefined();
  });

  it("odmawia danych wrażliwych przy roli ograniczonej do oddziału, choć kartoteki w oddziale są widoczne", async () => {
    const roleId = addSensitiveRole();
    const kasia = acme.addEmployee({ firstName: "Kasia", lastName: "Kierowniczka", products: ["hirahr"] });
    acme.assignRole({ accountId: kasia.accountId, roleId, scope: { type: "UNIT", unitId: unitKrakowId } });
    const caller = makeCaller(acme.id, kasia.accountId, kasia.employeeId);

    const capabilities = await getUserCapabilities(caller);
    expect(capabilities.readEmployees).toBe(true);
    expect(capabilities.readSensitive).toBe(false);
    expect(capabilities.updateSensitive).toBe(false);

    const scope = await assertPermissionScope(caller, HIRAHR_PERMISSIONS.keys["employees.read"]);
    expect(scope.type).toBe("LIMITED");
    await expect(
      assertOrganizationWidePermission(caller, HIRAHR_PERMISSIONS.keys["sensitive.read"]),
    ).rejects.toMatchObject({ status: 403, code: "PERMISSION_DENIED" });
  });

  it("odmawia danych wrażliwych bez dostępu do produktu, nawet Ownerowi firmy bez HiraHR", async () => {
    const noPlanOrg = fakeCore.organization({ name: "BezHR", domain: "bezhr.test" });
    const owner = noPlanOrg.addEmployee({ firstName: "Ola", lastName: "Nowak", isOwner: true });
    const caller = makeCaller(noPlanOrg.id, owner.accountId, owner.employeeId);

    expect((await getUserCapabilities(caller)).readSensitive).toBe(false);
    await expect(
      assertOrganizationWidePermission(caller, HIRAHR_PERMISSIONS.keys["sensitive.read"]),
    ).rejects.toMatchObject({ status: 403, code: "PRODUCT_ACCESS_REQUIRED" });
  });
});
