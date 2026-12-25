/**
 * Testy kosztów pracy (K-19, ADR-0128) na prawdziwych handlerach Next.js, prawdziwym odbiorcy zdarzeń i prawdziwym
 * PostgreSQL z RLS; Core zastępuje `createFakeCore`.
 *
 * Firma Acme w listopadzie 2026 (20 dni roboczych, czyli 160 godzin):
 * - Ewa: Kadry w zakresie całej firmy, umowa B2B (nie wchodzi do kosztów),
 * - Kasia: Kadry tylko w Magazynie, umowa B2B,
 * - Olga: przekazuje koszty, ale nie widzi danych wrażliwych, umowa B2B,
 * - Anna 8 000 zł, Jan 12 000 zł i Piotr 7 200 zł miesięcznie: przykład z ADR-0128.
 */
import {
  hirahrLaborCostMonthPublished,
  hirahrLaborCostMonthResourceId,
  joinHirahrLaborCostMonth,
  kivotasksEmployeeMonthResourceId,
  kivotasksProjectChanged,
  kivotasksTimeLogProjectMonthChanged,
  timotimeTimesheetApproved,
  timotimeTimesheetReopened,
  timotimeTimesheetResourceId,
  timotimeTimesheetTotals,
} from "@monorise-team/events";
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS, type ContractType, type Salary } from "@hirahr/contracts";
import { uuidv7, withUser } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as peopleRoute from "@/app/api/v1/labor-costs/[month]/people/route";
import * as publicationsRoute from "@/app/api/v1/labor-costs/[month]/publications/route";
import * as monthRoute from "@/app/api/v1/labor-costs/[month]/route";
import * as costUnitRoute from "@/app/api/v1/labor-costs/cost-units/[employeeId]/route";
import * as settingsRoute from "@/app/api/v1/labor-costs/settings/route";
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
import { createCoreEventConsumer } from "@/server/event-feed";
import { encryptField, generateKeyEntry } from "@/server/field-encryption";
import { invalidatePermissionCache } from "@/server/permissions";
import { shiftMonth } from "@/server/timesheet-service";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.labor-costs.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const MONTH = "2026-11";
const PORTAL = "018f0000-0000-7000-8000-0000000000a1";
const APP = "018f0000-0000-7000-8000-0000000000a2";
const previousKeys = process.env.HIRAHR_FIELD_ENCRYPTION_KEYS;

type Person = CreatedEmployeeWithAccount;

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let magazyn: string;
let finanse: string;
let [ewa, kasia, olga, anna, jan, piotr] = [] as unknown as [Person, Person, Person, Person, Person, Person];

async function call<P>(
  handler: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>,
  method: string,
  path: string,
  viewer: Person,
  params: P,
  body?: unknown,
) {
  const token = await acme.signUserToken(viewer.accountId, { audience: API });
  const request = new NextRequest(`${API}/api/v1/labor-costs${path}`, {
    method,
    headers: {
      host: "hira.localhost:3600",
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = await handler(request, { params: Promise.resolve(params) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
  return { status: response.status, ...((await response.json()) as { data: any; meta: any; error: any }) };
}

const monthOf = (viewer: Person, month = MONTH) => call(monthRoute.GET, "GET", `/${month}`, viewer, { month });
const peopleOf = (viewer: Person) => call(peopleRoute.GET, "GET", `/${MONTH}/people`, viewer, { month: MONTH });
const publish = (viewer: Person, fingerprint: string) =>
  call(publicationsRoute.POST, "POST", `/${MONTH}/publications`, viewer, { month: MONTH }, { fingerprint });
const setSettings = (viewer: Person, percents: Record<string, string | null> = {}) =>
  call(
    settingsRoute.PUT,
    "PUT",
    "/settings",
    viewer,
    {},
    { employmentPercent: null, mandatePercent: null, specificTaskPercent: null, ...percents },
  );
const setCostUnit = (viewer: Person, person: Person, unitId: string | null) =>
  call(
    costUnitRoute.PUT,
    "PUT",
    `/cost-units/${person.employeeId}`,
    viewer,
    { employeeId: person.employeeId },
    { unitId },
  );

const asEwa = () => ({ organizationId: acme.id, accountId: ewa.accountId });

interface ContractOptions {
  type?: ContractType;
  salary?: Partial<Salary> | null;
  startDate?: string;
  endDate?: string | null;
}

async function addContract(person: Person, options: ContractOptions = {}) {
  const { type = "INDEFINITE", salary = null, startDate = "2026-01-01", endDate = null } = options;
  const id = uuidv7();
  const full = salary && { amount: "8000.00", currency: "PLN", period: "MONTH", ...salary };
  await withUser(getDb(), asEwa(), (tx) =>
    tx.employmentContract.create({
      data: {
        id,
        organizationId: acme.id,
        employeeId: person.employeeId,
        type,
        startDate: new Date(startDate),
        endDate: endDate ? new Date(endDate) : null,
        ...(type === "INDEFINITE" ? { fteNumerator: 1, fteDenominator: 1 } : {}),
        salaryEncrypted:
          full && encryptField(JSON.stringify(full), { organizationId: acme.id, recordId: id, field: "salary" }),
        createdByAccountId: ewa.accountId,
      },
    }),
  );
}

async function handle(envelope: object) {
  return createCoreEventConsumer(getDb()).handle({ ...envelope, sequence: "1" });
}

function project(projectId: string, name: string, version = 1, resourceId = projectId) {
  return handle(
    kivotasksProjectChanged.create({
      id: uuidv7(),
      source: "kivotasks",
      organizationId: acme.id,
      resourceType: "project",
      resourceId,
      resourceVersion: version,
      data: { projectId, name, status: "STARTED", archived: false },
    }),
  );
}

function projectMonth(person: Person, hours: Record<string, number>, version = 1, resourceId?: string) {
  const { employeeId } = person;
  return handle(
    kivotasksTimeLogProjectMonthChanged.create({
      id: uuidv7(),
      source: "kivotasks",
      organizationId: acme.id,
      resourceType: "employee_month",
      resourceId: resourceId ?? kivotasksEmployeeMonthResourceId(employeeId, MONTH),
      resourceVersion: version,
      data: {
        employeeId,
        month: MONTH,
        projects: Object.entries(hours).map(([projectId, value]) => ({ projectId, minutes: value * 60 })),
        otherMinutes: 0,
      },
    }),
  );
}

function timesheet(person: Person, workMinutes: number) {
  const days = Array.from({ length: 30 }, (_, index) => {
    const date = `${MONTH}-${String(index + 1).padStart(2, "0")}`;
    const dayOff = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay()) || date === "2026-11-11";
    return {
      date,
      workMinutes: dayOff ? 0 : workMinutes,
      normMinutes: dayOff ? 0 : 480,
      overtimeMinutes: 0,
      nightMinutes: 0,
      dayOff,
      absent: false,
    };
  });
  return handle(
    timotimeTimesheetApproved.create({
      id: uuidv7(),
      source: "timotime",
      organizationId: acme.id,
      resourceType: "timesheet",
      resourceId: timotimeTimesheetResourceId(person.employeeId, MONTH),
      resourceVersion: 1,
      data: {
        employeeId: person.employeeId,
        month: MONTH,
        revision: 1,
        days,
        totals: timotimeTimesheetTotals(days),
      },
    }),
  );
}

/** Trzy osoby z ADR-0128: na Portalu klienta Anna ma 80 godzin, Jan 40, a Piotr 20. */
async function seedExample() {
  await addContract(anna, { salary: { amount: "8000.00" } });
  await addContract(jan, { salary: { amount: "12000.00" } });
  await addContract(piotr, { salary: { amount: "7200.00" } });
  await project(PORTAL, "Portal klienta");
  await projectMonth(anna, { [PORTAL]: 80 });
  await projectMonth(jan, { [PORTAL]: 40 });
  await projectMonth(piotr, { [PORTAL]: 20 });
}

const publishedCosts = () =>
  fakeCore.publishedEvents().filter((event) => event.type === hirahrLaborCostMonthPublished.type);

beforeAll(async () => {
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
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
  process.env.HIRAHR_APP_URL = "http://hirahr.localhost:3600";
  delete process.env.HIRAHR_CORE_JWKS;
});

afterAll(() => {
  if (previousKeys === undefined) delete process.env.HIRAHR_FIELD_ENCRYPTION_KEYS;
  else process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = previousKeys;
});

beforeEach(async () => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM" }).id;
  finanse = acme.addUnit({ name: "Finanse", type: "TEAM" }).id;
  const keys = HIRAHR_PERMISSIONS.keys;
  const role = (name: string, permissions: string[]) => acme.addRole({ name, product: "hirahr", permissions }).id;
  const hrRole = role("Kadry", Object.values(keys));
  const costsRole = role("Koszty", [keys["employees.read"], keys["labor_costs.manage"]]);

  const person = (firstName: string, lastName: string, unitIds: string[] = []) =>
    acme.addEmployee({ firstName, lastName, products: ["hirahr"], unitIds });
  ewa = person("Ewa", "Kadrowa");
  kasia = person("Kasia", "Oddziałowa");
  olga = person("Olga", "Rozliczeniowa");
  anna = person("Anna", "Nowak", [magazyn]);
  jan = person("Jan", "Kowalski", [magazyn]);
  piotr = person("Piotr", "Żółkiewski", [magazyn]);
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: kasia.accountId, roleId: hrRole, scope: { type: "UNIT", unitId: magazyn } });
  acme.assignRole({ accountId: olga.accountId, roleId: costsRole, scope: { type: "ORGANIZATION" } });

  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch);
  for (const office of [ewa, kasia, olga]) await addContract(office, { type: "B2B" });
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

describe("koszt miesiąca", () => {
  it("liczy przykład z ADR-0128 i pokazuje same sumy, bez kwot osób", async () => {
    await seedExample();
    const { status, data } = await monthOf(ewa);
    expect(status).toBe(200);
    expect(data).toMatchObject({
      month: MONTH,
      previousMonth: "2026-10",
      sums: {
        amountMinor: 27_200_00,
        employeeCount: 3,
        units: [{ unitId: magazyn, name: "Magazyn", depth: 0, totalMinor: 27_200_00, employeeCount: 3 }],
        projects: [
          {
            kind: "PROJECT",
            projectId: PORTAL,
            name: "Portal klienta",
            amountMinor: 7_900_00,
            minutes: 140 * 60,
            employeeCount: 3,
          },
          { kind: "OUTSIDE_PROJECTS", projectId: null, amountMinor: 19_300_00, minutes: 340 * 60, employeeCount: 3 },
        ],
      },
      withoutSurcharge: ["EMPLOYMENT"],
      missing: [],
      severalUnits: [],
      publication: null,
    });
    // Nikt z tej odpowiedzi nie odczyta pensji: nie ma w niej ani osób z kosztem, ani ich kwot
    expect(JSON.stringify(data)).not.toMatch(/:(800000|1200000|720000)\b|Nowak|Kowalski/);
  });

  it("nazywa osoby, których kosztu brakuje, i liczy pozostałe", async () => {
    await seedExample();
    const add = (firstName: string) => acme.addEmployee({ firstName, lastName: "Bez", products: ["hirahr"] });
    const [ada, basia, celina, daria] = [add("Ada"), add("Basia"), add("Celina"), add("Daria")];
    await addContract(basia);
    await addContract(celina, { salary: { amount: "2000.00", currency: "EUR" } });
    await addContract(daria, { type: "MANDATE", salary: { amount: "40.00", period: "HOUR" } });
    invalidateDirectoryCache();

    const reasons = async () =>
      (await monthOf(ewa)).data.missing.map(
        (item: { person: { firstName: string }; reason: string }) => `${item.person.firstName} ${item.reason}`,
      );
    expect(ada.employeeId).toBeTruthy();
    expect(await reasons()).toEqual([
      "Ada NO_CONTRACT",
      "Basia NO_SALARY",
      "Celina FOREIGN_CURRENCY",
      "Daria NO_APPROVED_MONTH",
    ]);

    // Zatwierdzony miesiąc w TimoTime daje godziny: 20 dni po 6 godzin po 40 zł
    await timesheet(daria, 360);
    expect(await reasons()).toEqual(["Ada NO_CONTRACT", "Basia NO_SALARY", "Celina FOREIGN_CURRENCY"]);
    const { data } = await monthOf(ewa);
    expect(data.sums).toMatchObject({ amountMinor: 27_200_00 + 4_800_00, employeeCount: 4 });
    expect(data.withoutSurcharge).toEqual(["EMPLOYMENT", "MANDATE"]);

    // Miesiąc otwarty ponownie przestaje być podstawą godzin
    await handle(
      timotimeTimesheetReopened.create({
        id: uuidv7(),
        source: "timotime",
        organizationId: acme.id,
        resourceType: "timesheet",
        resourceId: timotimeTimesheetResourceId(daria.employeeId, MONTH),
        resourceVersion: 2,
        data: { employeeId: daria.employeeId, month: MONTH, revision: 1 },
      }),
    );
    expect(await reasons()).toContain("Daria NO_APPROVED_MONTH");
  });

  it("po usunięciu danych osoby jej umowa bez daty końca przestaje być kosztem", async () => {
    await seedExample();
    const add = (firstName: string) =>
      acme.addEmployee({ firstName, lastName: "Dawna", products: ["hirahr"], status: "ANONYMIZED" });
    const removed: [Person, ContractOptions, string][] = [
      // 10 z 30 dni listopada, wcześniejsze miesiące w całości
      [add("Zofia"), { salary: { amount: "6000.00" } }, "2026-11-10T09:00:00Z"],
      [add("Wanda"), { salary: { amount: "9000.00" } }, "2026-10-20T09:00:00Z"],
      [add("Ula"), { salary: null }, "2026-10-20T09:00:00Z"],
      [add("Tola"), { salary: { amount: "5000.00" }, startDate: "2026-12-01" }, "2026-10-20T09:00:00Z"],
    ];
    for (const [person, contract, createdAt] of removed) {
      await addContract(person, contract);
      await getDb().personRemoval.create({
        data: {
          requestId: uuidv7(),
          organizationId: acme.id,
          employeeId: person.employeeId,
          createdAt: new Date(createdAt),
        },
      });
    }
    invalidateDirectoryCache();

    const november = (await monthOf(ewa)).data;
    expect(november.sums).toMatchObject({ amountMinor: 27_200_00 + 2_000_00, employeeCount: 4 });
    expect(november.missing).toEqual([]);

    // Wrzesień sprzed usunięcia zostaje bez zmian, razem z brakiem wynagrodzenia Uli
    const september = (await monthOf(ewa, "2026-09")).data;
    expect(september.sums).toMatchObject({ amountMinor: 27_200_00 + 15_000_00, employeeCount: 5 });
    expect(september.missing).toMatchObject([{ reason: "NO_SALARY" }]);
  });

  it("nie pokazuje ani nie przekazuje sum, gdy koszt mają dwie osoby", async () => {
    await addContract(anna, { salary: {} });
    await addContract(jan, { salary: {} });
    await addContract(piotr, { type: "B2B" });
    const { status, data } = await monthOf(ewa);
    expect(status).toBe(200);
    expect(data.sums).toBeNull();
    expect(JSON.stringify(data)).not.toContain("800000");

    const response = await publish(ewa, "0".repeat(64));
    expect(response.status).toBe(422);
    expect(response.error.message).toContain("mniej niż trzy osoby");
    expect(publishedCosts()).toHaveLength(0);
    expect(fakeCore.auditEntries()).toHaveLength(0);
  });

  it("wymaga miesiąca, który się skończył", async () => {
    const current = new Date().toISOString().slice(0, 7);
    expect((await monthOf(ewa, shiftMonth(current, 1))).status).toBe(422);
    expect((await monthOf(ewa, "2026-9")).status).toBe(422);
  });
});

describe("narzuty i jednostka kosztów", () => {
  it("dolicza narzut wpisany przez firmę, a pusty zostawia koszt bez narzutów", async () => {
    await seedExample();
    expect((await call(settingsRoute.GET, "GET", "/settings", ewa, {})).data).toEqual({
      employmentPercent: null,
      mandatePercent: null,
      specificTaskPercent: null,
    });
    const saved = await setSettings(ewa, { employmentPercent: "20.48" });
    expect(saved).toMatchObject({ status: 200, data: { employmentPercent: "20.48", mandatePercent: null } });
    const { data } = await monthOf(ewa);
    expect(data.sums.amountMinor).toBe(Math.round(27_200_00 * 1.2048));
    expect(data.withoutSurcharge).toEqual([]);

    expect((await setSettings(ewa, { employmentPercent: "120" })).status).toBe(422);
    expect((await setSettings(ewa, { employmentPercent: "20,48" })).status).toBe(422);
    await setSettings(ewa);
    expect((await monthOf(ewa)).data.sums.amountMinor).toBe(27_200_00);
  });

  it("koszt osoby z dwóch jednostek jest przy całej firmie, dopóki kadry nie wybiorą jednostki", async () => {
    const people = ["Ada", "Basia", "Celina", "Daria", "Eliza"].map((firstName) =>
      acme.addEmployee({
        firstName,
        lastName: "Dwoista",
        products: ["hirahr"],
        unitIds: firstName === "Ada" ? [magazyn, finanse] : [],
      }),
    );
    invalidateDirectoryCache();
    await seedExample();
    for (const person of people) await addContract(person, { salary: { amount: "5000.00" } });
    const ada = people[0]!;
    const rows = async () => {
      const { data } = await monthOf(ewa);
      return data.sums.units.map((row: { name: string | null; employeeCount: number }) => [
        row.name,
        row.employeeCount,
      ]);
    };
    expect((await monthOf(ewa)).data.severalUnits).toMatchObject([
      { person: { firstName: "Ada" }, units: [{ name: "Finanse" }, { name: "Magazyn" }], costUnitId: null },
    ]);
    expect(await rows()).toEqual([
      ["Magazyn", 3],
      [null, 5],
    ]);

    expect((await setCostUnit(ewa, ada, magazyn)).data).toEqual({ employeeId: ada.employeeId, unitId: magazyn });
    expect((await monthOf(ewa)).data.severalUnits).toMatchObject([{ costUnitId: magazyn }]);
    expect(await rows()).toEqual([
      ["Magazyn", 4],
      [null, 4],
    ]);
    // Jednostka spoza jednostek osoby i osoba spoza firmy
    expect((await setCostUnit(ewa, anna, finanse)).status).toBe(422);
    const stranger = { ...ada, employeeId: uuidv7() };
    expect((await setCostUnit(ewa, stranger, magazyn)).status).toBe(404);

    await setCostUnit(ewa, ada, null);
    expect(await rows()).toEqual([
      ["Magazyn", 3],
      [null, 5],
    ]);
  });
});

describe("uprawnienia", () => {
  it("koszty widzą tylko kadry w zakresie całej firmy", async () => {
    await seedExample();
    for (const viewer of [kasia, anna]) {
      expect((await monthOf(viewer)).status).toBe(403);
      expect((await peopleOf(viewer)).status).toBe(403);
      expect((await publish(viewer, "0".repeat(64))).status).toBe(403);
      expect((await call(settingsRoute.GET, "GET", "/settings", viewer, {})).status).toBe(403);
      expect((await setSettings(viewer)).status).toBe(403);
      expect((await setCostUnit(viewer, anna, magazyn)).status).toBe(403);
    }
  });

  it("bez podglądu danych wrażliwych są same sumy: bez kosztu osób, narzutów i wyboru jednostki", async () => {
    await seedExample();
    const { status, data } = await monthOf(olga);
    expect(status).toBe(200);
    expect((await peopleOf(olga)).status).toBe(403);
    // Z różnicy sum przed zmianą i po niej dałoby się wyliczyć cudzą pensję
    expect((await setSettings(olga, { employmentPercent: "10" })).status).toBe(403);
    expect((await setCostUnit(olga, anna, magazyn)).status).toBe(403);
    expect((await publish(olga, data.sums.fingerprint)).status).toBe(201);
  });

  it("koszt pojedynczych osób zostawia wpis w dzienniku dostępu dla każdej z nich", async () => {
    await seedExample();
    const logs = () =>
      withUser(getDb(), asEwa(), (tx) =>
        tx.sensitiveAccessLog.findMany({ select: { employeeId: true, action: true, fields: true } }),
      );
    await monthOf(ewa);
    expect(await logs()).toEqual([]);

    const { status, data } = await peopleOf(ewa);
    expect(status).toBe(200);
    expect(data.people).toMatchObject([
      {
        person: { firstName: "Jan" },
        contractTypes: ["INDEFINITE"],
        unit: { id: magazyn, name: "Magazyn" },
        amountMinor: 12_000_00,
        surchargeMinor: 0,
        minutes: 160 * 60,
        projects: [{ projectId: PORTAL, name: "Portal klienta", minutes: 40 * 60, amountMinor: 3_000_00 }],
      },
      { person: { firstName: "Anna" }, amountMinor: 8_000_00, projects: [{ amountMinor: 4_000_00 }] },
      { person: { firstName: "Piotr" }, amountMinor: 7_200_00, projects: [{ amountMinor: 900_00 }] },
    ]);
    const entries = await logs();
    expect(entries.map((entry) => entry.employeeId).sort()).toEqual(
      [anna, jan, piotr].map((person) => person.employeeId).sort(),
    );
    expect(entries.every((entry) => entry.action === "READ" && entry.fields.join() === "salary")).toBe(true);
  });
});

describe("przekazanie do FynraFinance", () => {
  it("wysyła zdarzenie tylko do FynraFinance i zostawia wpis w dzienniku firmy bez kwot", async () => {
    await seedExample();
    const { data } = await monthOf(ewa);
    const response = await publish(ewa, data.sums.fingerprint);
    expect(response).toMatchObject({
      status: 201,
      data: { revision: 1, publishedBy: "Ewa Kadrowa", employeeCount: 3, missingCount: 0, changed: false },
    });

    const [event, ...rest] = publishedCosts();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({
      source: "hirahr",
      organizationId: acme.id,
      resourceType: "labor_cost_month",
      resourceId: hirahrLaborCostMonthResourceId(MONTH, 1),
      resourceVersion: 1,
      recipients: ["fynrafinance"],
    });
    const month = joinHirahrLaborCostMonth([hirahrLaborCostMonthPublished.parse(event).data]);
    expect(month).toMatchObject({
      month: MONTH,
      revision: 1,
      currency: "PLN",
      amountMinor: 27_200_00,
      units: [{ unitId: magazyn, amountMinor: 27_200_00, employeeCount: 3 }],
      projects: [{ projectId: PORTAL, amountMinor: 7_900_00 }, { kind: "OUTSIDE_PROJECTS" }],
    });
    // Do innej aplikacji nie wychodzi nic o osobach ani nazwy
    for (const person of [anna, jan, piotr]) expect(JSON.stringify(event)).not.toContain(person.employeeId);

    expect(fakeCore.auditEntries()).toMatchObject([
      {
        organizationId: acme.id,
        action: "hirahr.labor_costs.published",
        actorAccountId: ewa.accountId,
        resourceId: MONTH,
        metadata: { month: MONTH, employees: 3, missing: 0 },
      },
    ]);
    expect(JSON.stringify(fakeCore.auditEntries())).not.toContain("2720000");
  });

  it("pokazuje zmianę danych po przekazaniu, a kolejne przekazanie ma nową wersję", async () => {
    await seedExample();
    const first = (await monthOf(ewa)).data.sums.fingerprint;
    await publish(ewa, first);
    expect((await monthOf(ewa)).data.publication).toMatchObject({ revision: 1, changed: false });

    // Kolejne zdarzenie z KivoTasks zmienia podział na projekty
    await projectMonth(piotr, { [PORTAL]: 40 }, 2);
    const { data } = await monthOf(ewa);
    expect(data.publication).toMatchObject({ revision: 1, changed: true });
    expect(data.sums.projects[0].amountMinor).toBe(8_800_00);

    const stale = await publish(ewa, first);
    expect(stale).toMatchObject({ status: 409, error: { code: "CONFLICT" } });
    expect(await publish(ewa, data.sums.fingerprint)).toMatchObject({ status: 201, data: { revision: 2 } });
    expect(publishedCosts().map((event) => event.resourceVersion)).toEqual([1, 2]);
    expect(fakeCore.auditEntries()).toHaveLength(2);
  });

  it("bez wpisu w dzienniku firmy niczego nie wysyła", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await seedExample();
    const { data } = await monthOf(ewa);
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.endsWith("/audit-log") ? new Response("{}", { status: 503 }) : fakeCore.fetch(input, init);
    });
    expect((await publish(ewa, data.sums.fingerprint)).status).toBe(503);
    expect(publishedCosts()).toEqual([]);
    expect((await monthOf(ewa)).data.publication).toBeNull();
  });
});

describe("zdarzenia z KivoTasks", () => {
  const minutesOnPortal = async () =>
    (await monthOf(ewa)).data.sums.projects.find((row: { projectId: string | null }) => row.projectId === PORTAL)
      .minutes;

  it("spóźniona starsza wersja nie zmienia nazwy projektu ani minut", async () => {
    await seedExample();
    await project(PORTAL, "Portal Acme", 3);
    await project(PORTAL, "Stara nazwa", 2);
    await projectMonth(anna, { [PORTAL]: 100 }, 5);
    await projectMonth(anna, { [PORTAL]: 1 }, 4);
    const { data } = await monthOf(ewa);
    expect(data.sums.projects[0]).toMatchObject({ name: "Portal Acme", minutes: 160 * 60 });

    // Miesiąc wyzerowany w KivoTasks znika z podziału: zostają dwie osoby, więc projekt nie ma już osobnej kwoty
    await projectMonth(anna, {}, 6);
    expect((await monthOf(ewa)).data.sums.projects).toMatchObject([
      { kind: "OUTSIDE_PROJECTS", employeeCount: 3, amountMinor: 27_200_00, includesSmaller: true },
    ]);
  });

  it("pokazuje projekt, którego nazwa jeszcze nie przyszła", async () => {
    await seedExample();
    for (const person of [anna, jan, piotr]) await projectMonth(person, { [APP]: 10 }, 2);
    expect((await monthOf(ewa)).data.sums.projects[0]).toMatchObject({ projectId: APP, name: null });
  });

  it("pomija zdarzenie z niezgodnym zasobem i nie zatrzymuje kanału", async () => {
    await seedExample();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const foreign = kivotasksEmployeeMonthResourceId(piotr.employeeId, MONTH);
    expect(await projectMonth(anna, { [PORTAL]: 1 }, 9, foreign)).toBe("processed");
    expect(await project(PORTAL, "Podmieniona nazwa", 9, APP)).toBe("processed");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(await minutesOnPortal()).toBe(140 * 60);
    expect((await monthOf(ewa)).data.sums.projects[0].name).toBe("Portal klienta");
  });
});
