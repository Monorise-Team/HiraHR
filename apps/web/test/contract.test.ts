/**
 * Testy zgodności HiraHR z kontraktem produktu Monorise (ADR-0046, ADR-0075) za pomocą
 * `defineProductContractTests`, `checkAuthentication` i `checkProductAccess` z `@monorise-team/testing`
 * oraz kontrola spójności opisu OpenAPI 3.1.
 *
 * Testy działają bez bazy PostgreSQL i bez gniazd TCP (atrapa `createFakeCore` podpięta pod
 * `globalThis.fetch`; wszystkie odmowy uwierzytelnienia, dostępu do produktu i uprawnień
 * kończą się przed warstwą bazy danych).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkAuthentication,
  checkProductAccess,
  createFakeCore,
  defineProductContractTests,
  formatViolations,
  type FakeCore,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as health from "@/app/api/v1/health/route";
import * as contractById from "@/app/api/v1/contracts/[contractId]/route";
import * as documentContent from "@/app/api/v1/documents/[documentId]/content/route";
import * as documentById from "@/app/api/v1/documents/[documentId]/route";
import * as documentStorageUsage from "@/app/api/v1/documents/storage-usage/route";
import * as leaveCalendar from "@/app/api/v1/leave/calendar/route";
import * as leaveDaysOff from "@/app/api/v1/leave/days-off/route";
import * as leaveRequestCancel from "@/app/api/v1/leave/requests/[requestId]/cancel/route";
import * as leaveRequestDecision from "@/app/api/v1/leave/requests/[requestId]/decision/route";
import * as leaveRequests from "@/app/api/v1/leave/requests/route";
import * as leaveWorkingDays from "@/app/api/v1/leave/working-days/route";
import * as me from "@/app/api/v1/me/route";
import * as person from "@/app/api/v1/people/[employeeId]/route";
import * as personContracts from "@/app/api/v1/people/[employeeId]/contracts/route";
import * as personDocuments from "@/app/api/v1/people/[employeeId]/documents/route";
import * as personDocumentsSummary from "@/app/api/v1/people/[employeeId]/documents-summary/route";
import * as personLeaveBalance from "@/app/api/v1/people/[employeeId]/leave-balance/route";
import * as personLeaveEntitlement from "@/app/api/v1/people/[employeeId]/leave-entitlements/[year]/route";
import * as personAccessLog from "@/app/api/v1/people/[employeeId]/sensitive-access-log/route";
import * as personTimesheet from "@/app/api/v1/people/[employeeId]/timesheets/[month]/route";
import * as personTimesheets from "@/app/api/v1/people/[employeeId]/timesheets/route";
import * as companyTimesheetsCsv from "@/app/api/v1/timesheets/[month]/csv/route";
import * as companyTimesheets from "@/app/api/v1/timesheets/[month]/route";
import * as personSensitive from "@/app/api/v1/people/[employeeId]/sensitive/route";
import * as people from "@/app/api/v1/people/route";
import * as positionById from "@/app/api/v1/positions/[positionId]/route";
import * as positions from "@/app/api/v1/positions/route";
import * as units from "@/app/api/v1/units/route";
import { route } from "@/server/api";
import { requireUser } from "@/server/auth";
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
import { buildOpenApiDocument, serializeOpenApiDocument } from "@/server/openapi";
import { assertPermission, invalidatePermissionCache } from "@/server/permissions";
import { ROUTE_LIST } from "@/server/routes";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.contract.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const API_ROUTES_DIR = resolve(import.meta.dirname, "../src/app/api/v1");
const COMMITTED_OPENAPI_PATH = resolve(import.meta.dirname, "../../../openapi/hirahr-api.json");

type NextRouteHandler = (
  request: NextRequest,
  context: { params: Promise<Record<string, string>> },
) => Promise<Response>;

function adapt<P>(fn: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>): NextRouteHandler {
  return (request, context) => fn(request, context as unknown as { params: Promise<P> });
}

const ROUTE_HANDLERS: Readonly<Record<string, NextRouteHandler>> = {
  "GET /api/v1/health": adapt(health.GET),
  "GET /api/v1/me": adapt(me.GET),
  "GET /api/v1/people": adapt(people.GET),
  "POST /api/v1/people": adapt(people.POST),
  "GET /api/v1/people/{employeeId}": adapt(person.GET),
  "PATCH /api/v1/people/{employeeId}": adapt(person.PATCH),
  "GET /api/v1/people/{employeeId}/sensitive": adapt(personSensitive.GET),
  "PUT /api/v1/people/{employeeId}/sensitive": adapt(personSensitive.PUT),
  "GET /api/v1/people/{employeeId}/sensitive-access-log": adapt(personAccessLog.GET),
  "POST /api/v1/people/{employeeId}/contracts": adapt(personContracts.POST),
  "PATCH /api/v1/contracts/{contractId}": adapt(contractById.PATCH),
  "DELETE /api/v1/contracts/{contractId}": adapt(contractById.DELETE),
  "GET /api/v1/positions": adapt(positions.GET),
  "POST /api/v1/positions": adapt(positions.POST),
  "PATCH /api/v1/positions/{positionId}": adapt(positionById.PATCH),
  "GET /api/v1/units": adapt(units.GET),
  "GET /api/v1/leave/requests": adapt(leaveRequests.GET),
  "POST /api/v1/leave/requests": adapt(leaveRequests.POST),
  "POST /api/v1/leave/requests/{requestId}/decision": adapt(leaveRequestDecision.POST),
  "POST /api/v1/leave/requests/{requestId}/cancel": adapt(leaveRequestCancel.POST),
  "GET /api/v1/leave/calendar": adapt(leaveCalendar.GET),
  "GET /api/v1/leave/days-off": adapt(leaveDaysOff.GET),
  "GET /api/v1/leave/working-days": adapt(leaveWorkingDays.GET),
  "GET /api/v1/people/{employeeId}/leave-balance": adapt(personLeaveBalance.GET),
  "PUT /api/v1/people/{employeeId}/leave-entitlements/{year}": adapt(personLeaveEntitlement.PUT),
  "GET /api/v1/people/{employeeId}/documents": adapt(personDocuments.GET),
  "POST /api/v1/people/{employeeId}/documents": adapt(personDocuments.POST),
  "GET /api/v1/people/{employeeId}/documents-summary": adapt(personDocumentsSummary.GET),
  "GET /api/v1/documents/storage-usage": adapt(documentStorageUsage.GET),
  "GET /api/v1/people/{employeeId}/timesheets": adapt(personTimesheets.GET),
  "GET /api/v1/people/{employeeId}/timesheets/{month}": adapt(personTimesheet.GET),
  "GET /api/v1/timesheets/{month}": adapt(companyTimesheets.GET),
  "GET /api/v1/timesheets/{month}/csv": adapt(companyTimesheetsCsv.GET),
  "GET /api/v1/documents/{documentId}/content": adapt(documentContent.GET),
  "PATCH /api/v1/documents/{documentId}": adapt(documentById.PATCH),
  "DELETE /api/v1/documents/{documentId}": adapt(documentById.DELETE),
};

function matchTemplate(template: string, pathname: string): Record<string, string> | null {
  const names: string[] = [];
  const pattern = template.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    names.push(name);
    return "([^/]+)";
  });
  const match = new RegExp(`^${pattern}$`).exec(pathname);
  if (!match) return null;
  return Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1]!)]));
}

async function dispatch(handlers: Readonly<Record<string, NextRouteHandler>>, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const key = `${method} ${url.pathname}`;
  let handler: NextRouteHandler | undefined;
  let params: Record<string, string> = {};
  // Ścieżki bez parametrów mają pierwszeństwo przed szablonami z {parametrem}
  const entries = Object.entries(handlers).sort(([a], [b]) => (a.includes("{") ? 1 : 0) - (b.includes("{") ? 1 : 0));
  for (const [routeKey, candidate] of entries) {
    const [routeMethod, template] = routeKey.split(" ") as [string, string];
    if (routeMethod !== method) continue;
    const matched = matchTemplate(template, url.pathname);
    if (matched) {
      handler = candidate;
      params = matched;
      break;
    }
  }
  if (!handler) {
    return new Response(
      JSON.stringify({
        data: null,
        meta: { requestId: "req_dispatch_404" },
        error: { code: "NOT_FOUND", message: `Nieznana trasa API: ${key}`, details: [] },
      }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
  }

  const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();
  const nextRequest = new NextRequest(request.url, {
    method: request.method,
    headers: request.headers,
    ...(body !== undefined && body.length > 0 ? { body } : {}),
  });
  return handler(nextRequest, { params: Promise.resolve(params) });
}

function listRoutePathsOnDisk(dir: string, prefix = "/api/v1"): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const openApiSegment = entry.name.replace(/^\[(.+)\]$/, "{$1}");
      paths.push(...listRoutePathsOnDisk(full, `${prefix}/${openApiSegment}`));
    } else if (entry.isFile() && entry.name === "route.ts") {
      paths.push(prefix);
    }
  }
  return paths.sort();
}

function collectSchemaRefs(value: unknown, refs: Set<string>): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaRefs(item, refs);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$ref" && typeof entry === "string") {
      refs.add(entry);
    } else {
      collectSchemaRefs(entry, refs);
    }
  }
}

let fakeCore: FakeCore;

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
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch as typeof fetch);
});

beforeEach(() => {
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  invalidatePermissionCache();
  resetMachineCoreTokenCache();
});

afterAll(() => {
  vi.restoreAllMocks();
});

await defineProductContractTests({
  productKey: "hirahr",
  baseUrl: API,
  audience: API,
  fakeCore: () => fakeCore,
  handler: (request) => dispatch(ROUTE_HANDLERS, request),
  routes: [
    // Trasa BFF `/me` zwraca profil i capabilities nawet przed włączeniem HiraHR i nie wymaga osobnego uprawnienia
    { method: "GET", path: "/api/v1/me", skipPermissionCheck: true, skipProductAccessCheck: true },
    { method: "GET", path: "/api/v1/timesheets/2026-10" },
    { method: "GET", path: "/api/v1/timesheets/2026-10/csv" },
  ],
  openApi: () => buildOpenApiDocument(),
  openApiOptions: {
    rawResponseOperations: ["getDocumentContent", "exportCompanyTimesheets"],
  },
});

describe("Kontrakt warstwy route() + requireUser() + assertPermission() (etap 0)", () => {
  // Przed pojawieniem się tras domenowych w etapie 1 weryfikujemy wspólną ścieżkę uprawnień i dostępu do produktu.
  const probeHandlers: Readonly<Record<string, NextRouteHandler>> = {
    "GET /api/v1/_contract-probe": route(async ({ request }) => {
      const caller = await requireUser(request);
      await assertPermission(caller, HIRAHR_PERMISSIONS.keys["employees.read"]);
      return { ok: true };
    }),
  };

  it("odrzuca brak tokenu, błędne tokeny (401) i brak uprawnienia (403 PERMISSION_DENIED)", async () => {
    const result = await checkAuthentication({
      productKey: "hirahr",
      baseUrl: API,
      audience: API,
      fakeCore,
      handler: (request) => dispatch(probeHandlers, request),
      routes: [{ method: "GET", path: "/api/v1/_contract-probe" }],
    });
    expect(result.passed, formatViolations(result.violations)).toBe(true);
  });

  it("odrzuca firmę bez Entitlement i konto bez AppAccess (403 PRODUCT_ACCESS_REQUIRED)", async () => {
    const result = await checkProductAccess({
      productKey: "hirahr",
      baseUrl: API,
      audience: API,
      fakeCore,
      handler: (request) => dispatch(probeHandlers, request),
      routes: [{ method: "GET", path: "/api/v1/_contract-probe" }],
    });
    expect(result.passed, formatViolations(result.violations)).toBe(true);
  });
});

describe("OpenAPI HiraHR API", () => {
  it("pokrywa dokładnie wszystkie pliki route.ts pod /api/v1 i wszystkie trasy w katalogu", () => {
    const document = buildOpenApiDocument();
    const diskPaths = listRoutePathsOnDisk(API_ROUTES_DIR);
    const openApiPaths = Object.keys(document.paths).sort();
    expect(openApiPaths).toEqual(diskPaths);

    const catalogOps = ROUTE_LIST.map((route) => `${route.method} ${route.path}`).sort();
    const dispatchedOps = Object.keys(ROUTE_HANDLERS).sort();
    expect(catalogOps).toEqual(dispatchedOps);
  });

  it("deklaruje schematy bezpieczeństwa bearerAuth i sessionCookie", () => {
    const document = buildOpenApiDocument();
    expect(Object.keys(document.components.securitySchemes).sort()).toEqual(["bearerAuth", "sessionCookie"]);
    expect(document.paths["/api/v1/health"]?.get?.security).toBeUndefined();
    expect(document.paths["/api/v1/me"]?.get?.security).toEqual([{ sessionCookie: [] }]);
  });

  it("nie ma zerwanych ani nieużywanych schematów w components.schemas i zgadza się z openapi/hirahr-api.json", () => {
    const document = buildOpenApiDocument();
    const schemaNames = new Set(Object.keys(document.components.schemas));
    const usedRefs = new Set<string>();
    collectSchemaRefs(document.paths, usedRefs);
    collectSchemaRefs(document.components.schemas, usedRefs);

    for (const ref of usedRefs) {
      expect(ref.startsWith("#/components/schemas/")).toBe(true);
      expect(schemaNames.has(ref.slice("#/components/schemas/".length)), `Brakujący schemat ${ref}`).toBe(true);
    }
    for (const name of schemaNames) {
      expect(usedRefs.has(`#/components/schemas/${name}`), `Nieużywany schemat ${name}`).toBe(true);
    }

    const committed = readFileSync(COMMITTED_OPENAPI_PATH, "utf8");
    expect(JSON.parse(committed)).toEqual(document);
    expect(committed).toBe(serializeOpenApiDocument(document));
    expect(serializeOpenApiDocument(buildOpenApiDocument())).toBe(committed);
  });
});
