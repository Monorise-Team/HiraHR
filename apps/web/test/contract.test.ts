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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { CONTRACT_ROUTES, dispatchNextRoute, ROUTE_HANDLERS, type NextRouteHandler } from "./helpers/api-routes";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.contract.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const API_ROUTES_DIR = resolve(import.meta.dirname, "../src/app/api/v1");
const COMMITTED_OPENAPI_PATH = resolve(import.meta.dirname, "../../../openapi/hirahr-api.json");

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
  handler: dispatchNextRoute,
  routes: CONTRACT_ROUTES,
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
      handler: (request) => dispatchNextRoute(request, probeHandlers),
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
      handler: (request) => dispatchNextRoute(request, probeHandlers),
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
