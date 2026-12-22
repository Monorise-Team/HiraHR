/**
 * Testy ewidencji czasu pracy HiraHR (K-11, ADR-0122) na prawdziwych handlerach Next.js, prawdziwym odbiorcy zdarzeń
 * i prawdziwym PostgreSQL z RLS; Core zastępuje `createFakeCore`.
 *
 * Firma Acme:
 * - Ewa: Kadry w zakresie całej firmy (zestawienie dla płac, zwolnienia lekarskie),
 * - Kasia: Kadry w zakresie Magazynu (bez zestawienia firmy),
 * - Jan: Kierownik w Magazynie,
 * - Anna (Magazyn): pracuje w TimoTime,
 * - Piotr (Finanse): bez ról.
 */
import {
  timotimeTimesheetApproved,
  timotimeTimesheetReopened,
  timotimeTimesheetResourceId,
  timotimeTimesheetTotals,
  type TimotimeTimesheetDay,
} from "@monorise-team/events";
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS, type LeaveType } from "@hirahr/contracts";
import { uuidv7, withUser } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as personMonthRoute from "@/app/api/v1/people/[employeeId]/timesheets/[month]/route";
import * as personMonthsRoute from "@/app/api/v1/people/[employeeId]/timesheets/route";
import * as csvRoute from "@/app/api/v1/timesheets/[month]/csv/route";
import * as companyRoute from "@/app/api/v1/timesheets/[month]/route";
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
import { invalidatePermissionCache } from "@/server/permissions";
import { shiftMonth } from "@/server/timesheet-service";

const API = "http://hira.localhost:3600";
const FAKE_CORE_URL = "http://core.timesheets.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const MONTH = "2026-10";

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
let ewa: CreatedEmployeeWithAccount;
let kasia: CreatedEmployeeWithAccount;
let jan: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;
let piotr: CreatedEmployeeWithAccount;

async function get<P>(
  handler: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>,
  path: string,
  viewer: CreatedEmployeeWithAccount,
  params: P,
) {
  const token = await acme.signUserToken(viewer.accountId, { audience: API });
  const request = new NextRequest(`${API}/api/v1${path}`, {
    headers: { host: "hira.localhost:3600", authorization: `Bearer ${token}` },
  });
  return handler(request, { params: Promise.resolve(params) });
}

async function json(response: Response) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
  return { status: response.status, body: (await response.json()) as { data: any; meta: any; error: any } };
}

const months = async (viewer: CreatedEmployeeWithAccount, person: CreatedEmployeeWithAccount, query = "") =>
  json(
    await get(personMonthsRoute.GET, `/people/${person.employeeId}/timesheets${query}`, viewer, {
      employeeId: person.employeeId,
    }),
  );
const personMonth = async (viewer: CreatedEmployeeWithAccount, person: CreatedEmployeeWithAccount, month = MONTH) =>
  json(
    await get(personMonthRoute.GET, `/people/${person.employeeId}/timesheets/${month}`, viewer, {
      employeeId: person.employeeId,
      month,
    }),
  );
const company = async (viewer: CreatedEmployeeWithAccount, month = MONTH) =>
  json(await get(companyRoute.GET, `/timesheets/${month}`, viewer, { month }));
const csv = (viewer: CreatedEmployeeWithAccount, rows = "SUMMARY", month = MONTH) =>
  get(csvRoute.GET, `/timesheets/${month}/csv?rows=${rows}`, viewer, { month });

/** Październik 2026: 8 godzin w dni robocze, weekendy wolne, wskazane dni to nieobecność. */
function buildDays(month: string, workMinutes: number, absentDates: readonly string[] = []): TimotimeTimesheetDay[] {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const length = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return Array.from({ length }, (_, index) => {
    const date = `${month}-${String(index + 1).padStart(2, "0")}`;
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const dayOff = weekday === 0 || weekday === 6;
    const absent = absentDates.includes(date);
    const work = dayOff || absent ? 0 : workMinutes;
    return {
      date,
      workMinutes: work,
      normMinutes: dayOff ? 0 : 480,
      overtimeMinutes: Math.max(0, work - 480),
      nightMinutes: 0,
      dayOff,
      absent,
    };
  });
}

interface EventOptions {
  version: number;
  revision?: number;
  month?: string;
  workMinutes?: number;
  absentDates?: readonly string[];
  resourceId?: string;
}

async function handle(envelope: object) {
  return createCoreEventConsumer(getDb()).handle({ ...envelope, sequence: "1" });
}

function envelopeOf(person: CreatedEmployeeWithAccount, { version, month = MONTH, resourceId }: EventOptions) {
  return {
    id: uuidv7(),
    source: "timotime",
    organizationId: acme.id,
    resourceType: "timesheet",
    resourceId: resourceId ?? timotimeTimesheetResourceId(person.employeeId, month),
    resourceVersion: version,
  };
}

function approve(person: CreatedEmployeeWithAccount, options: EventOptions) {
  const { month = MONTH, revision = 1, workMinutes = 480, absentDates } = options;
  const days = buildDays(month, workMinutes, absentDates);
  return handle(
    timotimeTimesheetApproved.create({
      ...envelopeOf(person, options),
      data: { employeeId: person.employeeId, month, revision, days, totals: timotimeTimesheetTotals(days) },
    }),
  );
}

function reopen(person: CreatedEmployeeWithAccount, options: EventOptions) {
  const { month = MONTH, revision = 1 } = options;
  return handle(
    timotimeTimesheetReopened.create({
      ...envelopeOf(person, options),
      data: { employeeId: person.employeeId, month, revision },
    }),
  );
}

const asEwa = () => ({ organizationId: acme.id, accountId: ewa.accountId });

async function addLeave(person: CreatedEmployeeWithAccount, type: LeaveType, date: string) {
  await withUser(getDb(), asEwa(), (tx) =>
    tx.leaveRequest.create({
      data: {
        id: uuidv7(),
        organizationId: acme.id,
        employeeId: person.employeeId,
        type,
        startDate: new Date(date),
        endDate: new Date(date),
        workingDays: 1,
        status: "APPROVED",
        requestedByAccountId: ewa.accountId,
        decidedByAccountId: ewa.accountId,
        decidedAt: new Date(),
      },
    }),
  );
}

async function addContract(
  person: CreatedEmployeeWithAccount,
  type: "INDEFINITE" | "B2B",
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
        startDate: new Date(startDate),
        endDate: endDate ? new Date(endDate) : null,
        ...(type === "INDEFINITE" ? { fteNumerator: 1, fteDenominator: 1 } : {}),
        createdByAccountId: ewa.accountId,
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
  process.env.HIRAHR_APP_URL = "http://hirahr.localhost:3600";
  delete process.env.HIRAHR_CORE_JWKS;
});

beforeEach(() => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  acme.grantEntitlement("hirahr");
  const magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM" });
  const finanse = acme.addUnit({ name: "Finanse", type: "TEAM" });
  const keys = HIRAHR_PERMISSIONS.keys;
  const hrRole = acme.addRole({ name: "Kadry", product: "hirahr", permissions: Object.values(keys) }).id;
  const managerRole = acme.addRole({
    name: "Kierownik",
    product: "hirahr",
    permissions: [keys["employees.read"], keys["leave.approve"]],
  }).id;

  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", products: ["hirahr"] });
  kasia = acme.addEmployee({ firstName: "Kasia", lastName: "Oddziałowa", products: ["hirahr"] });
  jan = acme.addEmployee({ firstName: "Jan", lastName: "Kierownik", products: ["hirahr"], unitIds: [magazyn.id] });
  anna = acme.addEmployee({ firstName: "Anna", lastName: "Nowak", products: ["hirahr"], unitIds: [magazyn.id] });
  piotr = acme.addEmployee({ firstName: "Piotr", lastName: "Żółkiewski", products: ["hirahr"], unitIds: [finanse.id] });
  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: kasia.accountId, roleId: hrRole, scope: { type: "UNIT", unitId: magazyn.id } });
  acme.assignRole({ accountId: jan.accountId, roleId: managerRole, scope: { type: "UNIT", unitId: magazyn.id } });

  vi.spyOn(globalThis, "fetch").mockImplementation(fakeCore.fetch);
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
});

describe("odbiór miesięcy z TimoTime", () => {
  it("ponowne otwarcie zostawia liczby do wglądu, a kolejne zatwierdzenie je zastępuje", async () => {
    expect(await approve(anna, { version: 1 })).toBe("processed");
    // Październik 2026 ma 22 dni robocze
    expect((await months(anna, anna)).body.data).toMatchObject([
      { month: MONTH, state: "APPROVED", revision: 1, reopenedAt: null, totals: { workMinutes: 22 * 480 } },
    ]);

    await reopen(anna, { version: 2 });
    const [reopened] = (await months(anna, anna)).body.data;
    expect(reopened).toMatchObject({ state: "REOPENED", totals: { workMinutes: 22 * 480 } });
    expect(reopened.reopenedAt).not.toBeNull();

    await approve(anna, { version: 3, revision: 2, workMinutes: 540 });
    expect((await personMonth(anna, anna)).body.data).toMatchObject({
      state: "APPROVED",
      revision: 2,
      reopenedAt: null,
      totals: { workMinutes: 22 * 540, overtimeMinutes: 22 * 60 },
    });
  });

  it("spóźnione starsze zdarzenie niczego nie zmienia, także gdy otwarcie przyszło przed zatwierdzeniem", async () => {
    await approve(anna, { version: 3, revision: 2, workMinutes: 540 });
    await reopen(anna, { version: 2 });
    await approve(anna, { version: 1 });
    expect((await months(anna, anna)).body.data).toMatchObject([
      { state: "APPROVED", revision: 2, totals: { workMinutes: 22 * 540 } },
    ]);

    await reopen(jan, { version: 2 });
    await approve(jan, { version: 1 });
    expect((await personMonth(jan, jan)).body.data).toMatchObject({ state: "REOPENED", totals: null, days: [] });

    // Otwarcie zatwierdzenia, które do nas nie dotarło: starych liczb nie pokazujemy
    await approve(piotr, { version: 1 });
    await reopen(piotr, { version: 4, revision: 2 });
    expect((await personMonth(piotr, piotr)).body.data).toMatchObject({ state: "REOPENED", totals: null, days: [] });
  });

  it("pomija zdarzenie z niezgodnym zasobem i nie zatrzymuje kanału", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const foreign = timotimeTimesheetResourceId(piotr.employeeId, MONTH);
    expect(await approve(anna, { version: 1, resourceId: foreign })).toBe("processed");
    expect(warn).toHaveBeenCalledOnce();
    expect((await months(anna, anna)).body.data).toEqual([]);
  });
});

describe("czas pracy osoby", () => {
  it("widzi ją sama osoba i employees.read w jej zakresie, a inni dostają 404", async () => {
    await approve(anna, { version: 1 });
    for (const viewer of [anna, jan, kasia, ewa]) expect((await months(viewer, anna)).status).toBe(200);
    expect((await months(piotr, anna)).status).toBe(404);
    expect((await personMonth(piotr, anna)).status).toBe(404);
    expect((await months(jan, piotr)).status).toBe(404);
    expect((await personMonth(anna, anna, "2026-09")).status).toBe(404);
    expect((await personMonth(anna, anna, "2026-9")).status).toBe(422);
  });

  it("stronicuje miesiące od najnowszego", async () => {
    for (const month of ["2026-08", "2026-09", "2026-10"]) await approve(anna, { version: 1, month });
    const first = await months(anna, anna, "?limit=2");
    expect(first.body.data.map((item: { month: string }) => item.month)).toEqual(["2026-10", "2026-09"]);
    const second = await months(anna, anna, `?limit=2&cursor=${first.body.meta.nextCursor}`);
    expect(second.body.data.map((item: { month: string }) => item.month)).toEqual(["2026-08"]);
    expect(second.body.meta.nextCursor).toBeNull();
  });

  it("dokłada rodzaj nieobecności, a zwolnienie lekarskie pokazuje tylko osobie i kadrom całej firmy", async () => {
    await approve(anna, { version: 1, absentDates: ["2026-10-05", "2026-10-06", "2026-10-07"] });
    await addLeave(anna, "VACATION", "2026-10-05");
    await addLeave(anna, "SICK", "2026-10-06");
    const types = async (viewer: CreatedEmployeeWithAccount) =>
      (await personMonth(viewer, anna)).body.data.days
        .filter((day: { absent: boolean }) => day.absent)
        .map((day: { absenceType: string | null }) => day.absenceType);
    expect(await types(anna)).toEqual(["VACATION", "SICK", null]);
    expect(await types(ewa)).toEqual(["VACATION", "SICK", null]);
    expect(await types(kasia)).toEqual(["VACATION", null, null]);
    expect(await types(jan)).toEqual(["VACATION", null, null]);
  });
});

describe("zestawienie firmy", () => {
  it("wymaga timesheets.export w zakresie całej firmy i miesiąca, który się skończył", async () => {
    for (const viewer of [kasia, jan, anna]) {
      expect((await company(viewer)).status).toBe(403);
      expect((await csv(viewer)).status).toBe(403);
    }
    expect((await company(ewa)).status).toBe(200);
    const current = new Date().toISOString().slice(0, 7);
    expect((await company(ewa, shiftMonth(current, 1))).status).toBe(422);
    expect(fakeCore.auditEntries()).toHaveLength(0);
  });

  it("pokazuje sumy i osoby czekające według umów, bez osób z innych firm", async () => {
    await approve(anna, { version: 1 });
    // Kasia: umowa od listopada, Piotr: tylko B2B, Jan: umowa skończyła się w październiku, Ewa: brak umów w HiraHR
    await addContract(kasia, "INDEFINITE", "2026-11-01");
    await addContract(piotr, "B2B", "2026-01-01");
    await addContract(jan, "INDEFINITE", "2026-01-01", "2026-10-15");

    const names = (items: { person: { firstName: string }; reason?: string }[]) =>
      items.map(({ person, reason }) => (reason ? `${person.firstName} ${reason}` : person.firstName));
    const { data } = (await company(ewa)).body;
    expect(data).toMatchObject({ month: MONTH, previousMonth: "2026-09" });
    expect(names(data.approved)).toEqual(["Anna"]);
    expect(names(data.waiting)).toEqual(["Ewa NOT_APPROVED", "Jan NOT_APPROVED"]);

    // Miesiąc otwarty ponownie wraca do czekających, także przy samym B2B
    await approve(piotr, { version: 1 });
    await reopen(piotr, { version: 2 });
    expect(names((await company(ewa)).body.data.waiting)).toEqual([
      "Ewa NOT_APPROVED",
      "Jan NOT_APPROVED",
      "Piotr REOPENED",
    ]);

    const globex = fakeCore.organization({ name: "Globex", domain: "globex.test" });
    globex.grantEntitlement("hirahr");
    const [acmeOrganization, celina] = [
      acme,
      globex.addEmployee({ firstName: "Celina", lastName: "Globexowa", isOwner: true }),
    ];
    acme = globex;
    expect((await company(celina)).body.data.approved).toEqual([]);
    acme = acmeOrganization;
  });

  it("CSV zawiera też czekających, a pobranie zostawia wpis w dzienniku firmy", async () => {
    await approve(anna, { version: 1, absentDates: ["2026-10-06"] });
    await addLeave(anna, "SICK", "2026-10-06");
    const summary = await csv(ewa);
    expect(summary.headers.get("content-disposition")).toBe('attachment; filename="ewidencja-czasu-pracy-2026-10.csv"');
    const lines = (await summary.text()).split("\r\n");
    expect(lines).toContain("Nowak;Anna;2026-10;Zatwierdzony;10080;10560;0;0;0;1");
    expect(lines).toContain("Żółkiewski;Piotr;2026-10;Czeka na zatwierdzenie;;;;;;");

    const days = (await (await csv(ewa, "DAYS")).text()).split("\r\n");
    expect(days).toHaveLength(31 + 2);
    expect(days).toContain("Nowak;Anna;2026-10-06;0;480;0;0;Nie;Tak;Zwolnienie lekarskie");

    expect(fakeCore.auditEntries()).toMatchObject([
      {
        organizationId: acme.id,
        action: "hirahr.timesheets.exported",
        actorAccountId: ewa.accountId,
        resourceId: MONTH,
        metadata: { month: MONTH, rows: "SUMMARY", approved: 1, waiting: 4 },
      },
      { metadata: { rows: "DAYS" } },
    ]);
  });

  it("bez wpisu w dzienniku firmy nie wydaje pliku", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    await approve(anna, { version: 1 });
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.endsWith("/audit-log") ? new Response("{}", { status: 503 }) : fakeCore.fetch(input, init);
    });
    const response = await csv(ewa);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("Nowak");
  });
});
