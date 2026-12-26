/**
 * Tryb wsparcia (ADR-0119): operator Monorise ogląda kartoteki firmy za zgodą Ownera, bez prywatnych danych osób.
 * Pełna droga na prawdziwych trasach: logowanie, sesja w PostgreSQL, odczyt z wpisem w dzienniku firmy i odmowa każdej
 * zmiany. Core udaje `createFakeCore`.
 *
 * Wymaga uruchomionej bazy testowej PostgreSQL (`pnpm db:up && pnpm db:migrate`).
 */
import { timotimeTimesheetTotals } from "@monorise-team/events";
import { checkSupportMode, createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { uuidv7, withOrganizationSystem, withUser, type Actor } from "@hirahr/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import * as callback from "@/app/api/auth/callback/route";
import * as signIn from "@/app/api/auth/sign-in/route";
import { config } from "@/server/config";
import { resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import { invalidateDirectoryCache } from "@/server/core-directory";
import { CORE_AUDIT_WRITE_SCOPE, CORE_MACHINE_SCOPES, CORE_PERMISSIONS_REGISTER_SCOPE } from "@/server/core-machine";
import { registerWithCore } from "@/server/core-registration";
import { deleteCompanyData } from "@/server/data-deletions";
import { getDb } from "@/server/db";
import { encryptField, generateKeyEntry } from "@/server/field-encryption";
import { invalidatePermissionCache } from "@/server/permissions";
import { ROUTE_LIST, ROUTES, SUPPORT_ROUTES } from "@/server/routes";
import { dispatchNextRoute } from "./helpers/api-routes";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.support.test";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const MONTH = "2026-11";

/** Prywatne dane Jana, których operator nie może zobaczyć w żadnej odpowiedzi. */
const PRIVATE = {
  dateOfBirth: "1990-01-01",
  personalEmail: "jan.prywatny@poczta.test",
  personalPhone: "+48 600 100 200",
  street: "Długa 5",
  note: "Dodatek za znajomość niemieckiego",
};

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let jan: Actor & { employeeId: string };
let ids: Record<string, string>;
/** Firmy z tych testów, także założone przez `checkSupportMode`, żeby usunąć tylko ich sesje. */
let organizationSpy: MockInstance<FakeCore["organization"]>;

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

async function handler(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === "/api/auth/sign-in") return signIn.GET(request);
  if (pathname === "/api/auth/callback") return callback.GET(request);
  return dispatchNextRoute(request);
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0] ?? "")
    .filter((pair) => !pair.endsWith("="))
    .join("; ");

/** Zwykłe logowanie produktu, które w Core kończy operator z ważnym wejściem. */
async function signInAsOperator(entryId: string): Promise<string> {
  const started = await handler(new Request(`${API}/api/auth/sign-in`));
  const callbackUrl = fakeCore.approveSupportSignIn(entryId, started.headers.get("location") ?? "");
  return cookiesOf(await handler(new Request(callbackUrl, { headers: { cookie: cookiesOf(started) } })));
}

async function enterAsOperator() {
  const grant = fakeCore.grantSupportAccess(acme.id, { products: ["hirahr"], durationHours: 48 });
  const entry = fakeCore.enterSupport(grant.id, { product: "hirahr" });
  const cookie = await signInAsOperator(entry.id);
  const { origin, host } = new URL(config.appUrl);
  const send = async (method: string, path: string, body?: unknown) => {
    const response = await handler(
      new Request(`${origin}${path}`, {
        method,
        headers: { cookie, origin, host, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy odpowiedzi API swobodnie
    const { data, error } = (await response.json()) as { data: any; error: any };
    return { status: response.status, data, error };
  };
  return { grant, entry, send };
}

/** Kartoteka Jana z Magazynu: prywatne dane, umowa z notatką i pensją, zwolnienie lekarskie i zamknięty listopad. */
async function addJan(): Promise<void> {
  const { organizationId, accountId, employeeId } = jan;
  const positionId = uuidv7();
  const contractId = uuidv7();
  ids = { employeeId, positionId, contractId, month: MONTH };
  const days = Array.from({ length: 30 }, (_, index) => {
    const date = `${MONTH}-${String(index + 1).padStart(2, "0")}`;
    const dayOff = [0, 6].includes(day(date).getUTCDay());
    const absent = date === "2026-11-03";
    const workMinutes = dayOff || absent ? 0 : 480;
    return { date, workMinutes, normMinutes: dayOff ? 0 : 480, overtimeMinutes: 0, nightMinutes: 0, dayOff, absent };
  });

  await withUser(getDb(), jan, async (tx) => {
    await tx.position.create({ data: { id: positionId, organizationId, name: "Magazynier" } });
    await tx.employeeProfile.create({
      data: {
        organizationId,
        employeeId,
        dateOfBirth: day(PRIVATE.dateOfBirth),
        personalEmail: PRIVATE.personalEmail,
        personalPhone: PRIVATE.personalPhone,
        homeAddress: { street: PRIVATE.street, postalCode: "00-001", city: "Warszawa", country: "PL" },
        peselEncrypted: encryptField("90010112318", { organizationId, recordId: employeeId, field: "pesel" }),
      },
    });
    await tx.employmentContract.create({
      data: {
        id: contractId,
        organizationId,
        employeeId,
        type: "INDEFINITE",
        startDate: day("2026-01-01"),
        fteNumerator: 1,
        fteDenominator: 1,
        positionId,
        notes: PRIVATE.note,
        salaryEncrypted: encryptField(JSON.stringify({ amount: "9000.00", currency: "PLN", period: "MONTH" }), {
          organizationId,
          recordId: contractId,
          field: "salary",
        }),
        createdByAccountId: accountId,
      },
    });
    await tx.leaveRequest.create({
      data: {
        id: uuidv7(),
        organizationId,
        employeeId,
        type: "SICK",
        startDate: day("2026-11-03"),
        endDate: day("2026-11-03"),
        workingDays: 1,
        status: "APPROVED",
        requestedByAccountId: accountId,
        decidedByAccountId: accountId,
        decidedAt: day("2026-11-03"),
      },
    });
  });
  await withOrganizationSystem(getDb(), organizationId, (tx) =>
    tx.employeeTimesheet.create({
      data: {
        organizationId,
        employeeId,
        month: MONTH,
        state: "APPROVED",
        resourceVersion: 1,
        revision: 1,
        days,
        totals: { ...timotimeTimesheetTotals(days) },
        approvedAt: day("2026-12-01"),
      },
    }),
  );
}

const VIEWS = SUPPORT_ROUTES.filter(({ path }) => path !== ROUTES.getMe.path);

const CLOSED_ROUTES = ROUTE_LIST.filter(
  (route) => route.method === "GET" && route.path !== ROUTES.getHealth.path && !SUPPORT_ROUTES.includes(route),
);

const urlOf = (path: string) => path.replace(/\{(\w+)\}/g, (_match, name: string) => ids[name] ?? uuidv7());

beforeAll(async () => {
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
  delete process.env.HIRAHR_CORE_JWKS;
  fakeCore = await createFakeCore({
    issuer: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
    products: [
      {
        key: "hirahr",
        clientId: "hirahr-web",
        clientSecret: CLIENT_SECRET,
        scopes: [CORE_PERMISSIONS_REGISTER_SCOPE, CORE_AUDIT_WRITE_SCOPE, ...CORE_MACHINE_SCOPES.split(" ")],
      },
    ],
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch as typeof fetch);
  // Prawdziwy manifest: operator dostaje tylko uprawnienia z `support: true`
  await registerWithCore({
    coreAuthUrl: FAKE_CORE_URL,
    coreApiUrl: FAKE_CORE_URL,
    clientId: "hirahr-web",
    clientSecret: CLIENT_SECRET,
    fetch: fakeCore.fetch,
  });
  organizationSpy = vi.spyOn(fakeCore, "organization");

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  acme.addEmployee({ firstName: "Anna", lastName: "Nowak", isOwner: true, products: ["hirahr"] });
  const magazyn = acme.addUnit({ name: "Magazyn" });
  const { accountId, employeeId } = acme.addEmployee({
    firstName: "Jan",
    lastName: "Kowalski",
    products: ["hirahr"],
    unitIds: [magazyn.id],
  });
  jan = { organizationId: acme.id, accountId, employeeId };
  await addJan();
});

beforeEach(() => {
  // Jedna awaria dziennika ma dojść do produktu, a nie zniknąć w ponowieniu
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();
});

afterAll(async () => {
  // Test nie wgrywa plików, więc sprzątanie nie potrzebuje magazynu S3
  await deleteCompanyData(getDb(), { organizationId: acme.id, requestId: uuidv7() }, undefined, {
    deleteFiles: async () => {},
  });
  const organizationIds = organizationSpy.mock.results.map(({ value }) => (value as FakeOrganizationBuilder).id);
  await getDb().session.deleteMany({ where: { organizationId: { in: organizationIds } } });
  setCoreRetryForTests();
  vi.restoreAllMocks();
});

describe("tryb wsparcia w HiraHR", () => {
  it("spełnia kontrakt: sam odczyt, dziennik przed danymi i odmowa tokenu w nagłówku", async () => {
    const changes = ROUTE_LIST.filter(({ method }) => method !== "GET");
    const result = await checkSupportMode({
      productKey: "hirahr",
      audience: API,
      baseUrl: API,
      fakeCore,
      handler,
      // Pozostałe odczyty odpowiadają 403 bez wpisu w dzienniku; sprawdza je osobny test niżej
      routes: [...SUPPORT_ROUTES, ...changes].map(({ method, path }) => ({ method, path: urlOf(path) })),
      support: { skip: [ROUTES.getMe.path] },
    });
    expect(result).toEqual({ passed: true, violations: [] });
  });

  it("`/me` pokazuje firmę, termin i sam podgląd", async () => {
    const { entry, send } = await enterAsOperator();
    const { status, data } = await send("GET", ROUTES.getMe.path);
    expect(status).toBe(200);
    // Zgoda trwa 48 godzin, ale jedno wejście kończy się po 12 godzinach. Token zna termin co do sekundy
    const accessUntil = Date.parse(entry.enteredAt) + 12 * 60 * 60_000;
    const expiresAt = new Date(Math.floor(accessUntil / 1000) * 1000).toISOString();
    expect(data).toMatchObject({
      account: { email: null },
      employee: { fullName: "Zespół Monorise" },
      organization: { id: acme.id, name: "Acme" },
      apps: { products: [], portal: false },
      support: { expiresAt },
    });
    const { hasProductAccess, readEmployees, ...others } = data.capabilities;
    expect({ hasProductAccess, readEmployees }).toEqual({ hasProductAccess: true, readEmployees: true });
    expect(Object.values(others).every((allowed) => allowed === false)).toBe(true);
  });

  it("otwiera każdy dozwolony widok, a Owner widzi go w dzienniku firmy", async () => {
    const { grant, send } = await enterAsOperator();
    const answers: string[] = [];
    for (const { path } of VIEWS) {
      const { status, error } = await send("GET", urlOf(path));
      answers.push(`${status} ${path}${error ? ` ${error.message}` : ""}`);
    }
    expect(answers).toEqual(VIEWS.map(({ path }) => `200 ${path}`));

    const entries = fakeCore.auditEntries().filter(({ supportAccessGrantId }) => supportAccessGrantId === grant.id);
    expect(entries.map(({ action, actorType, resourceId }) => `${action} ${actorType} ${resourceId}`)).toEqual(
      VIEWS.map(({ path }) => `hirahr.support.viewed OPERATOR ${path}`),
    );
  });

  it("pokazuje umowę Jana bez prywatnych danych, notatek i śladu wrażliwych pól", async () => {
    const stored = await withUser(getDb(), jan, (tx) => tx.employeeProfile.findFirst());
    expect(stored?.personalEmail).toBe(PRIVATE.personalEmail);

    const { send } = await enterAsOperator();
    const { data } = await send("GET", `/api/v1/people/${jan.employeeId}`);
    expect(data).toMatchObject({
      firstName: "Jan",
      privateDataHidden: true,
      contracts: [{ type: "INDEFINITE", position: { name: "Magazynier" }, notes: null, hasSalary: false }],
    });
    expect(Object.values(data.profile).every((value) => value === null)).toBe(true);
    expect(Object.values(data.sensitive).every((present) => present === false)).toBe(true);
    for (const value of Object.values(PRIVATE)) expect(JSON.stringify(data)).not.toContain(value);
  });

  it("w miesiącu pracy pokazuje nieobecność, ale nie jej rodzaj", async () => {
    const { send } = await enterAsOperator();
    const { data } = await send("GET", `/api/v1/people/${jan.employeeId}/timesheets/${MONTH}`);
    expect(data.days).toHaveLength(30);
    expect(data.days[2]).toMatchObject({ date: "2026-11-03", absent: true, absenceType: null });
  });

  it("nazwy jednostek bierze z katalogu produktu, bo Core nie przyjmuje tokenu operatora", async () => {
    const { send } = await enterAsOperator();
    const { data } = await send("GET", ROUTES.listUnits.path);
    expect(data.map(({ name }: { name: string }) => name)).toContain("Magazyn");
  });

  it("nie daje danych wrażliwych, urlopów, dokumentów ani zestawień firmy", async () => {
    const { grant, send } = await enterAsOperator();
    expect(CLOSED_ROUTES).toEqual(
      expect.arrayContaining([
        ROUTES.getSensitiveData,
        ROUTES.listLeaveRequests,
        ROUTES.getDocumentContent,
        ROUTES.exportCompanyTimesheets,
        ROUTES.getWorkforceReport,
      ]),
    );
    for (const { path } of CLOSED_ROUTES) {
      const { status, error } = await send("GET", urlOf(path));
      expect({ path, status, message: error?.message }).toEqual({
        path,
        status: 403,
        message: "Ten widok nie jest dostępny w trybie wsparcia",
      });
    }
    const entries = fakeCore.auditEntries().filter(({ supportAccessGrantId }) => supportAccessGrantId === grant.id);
    expect(entries).toEqual([]);
  });

  it("odmawia zmian z powodem, a po odwołaniu zgody nie zaczyna nowej sesji", async () => {
    const { grant, entry, send } = await enterAsOperator();
    const change = await send("PATCH", `/api/v1/people/${jan.employeeId}`, { personalPhone: "+48 111 222 333" });
    expect(change).toMatchObject({ status: 403, error: { message: "Tryb wsparcia pozwala tylko oglądać dane" } });

    fakeCore.revokeSupportAccess(grant.id);
    expect(await signInAsOperator(entry.id)).toBe("");
  });
});
