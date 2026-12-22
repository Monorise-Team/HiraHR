/**
 * Testy integracji K-05 (ADR-0105, HiraHR#25): publikacja zatwierdzonych i anulowanych nieobecności
 * do kanału zdarzeń MonoriseCore (`POST /core/v1/products/hirahr/events`) z transakcyjnym outboxem
 * na prawdziwej bazie PostgreSQL z RLS (bez kopii magazynu w pamięci) i atrapie `createFakeCore`.
 *
 * Pokrycie:
 * - akceptacja oczekującego wniosku emituje `hirahr.absence.approved`,
 * - wpis kadr i zwolnienie lekarskie emitują `hirahr.absence.approved` bez rodzaju nieobecności, uwag, imion i e-maili,
 * - wycofanie / anulowanie obowiązującej nieobecności emituje `hirahr.absence.cancelled`,
 * - oczekujące i odrzucone wnioski (oraz wycofanie oczekującego) nie emitują nic,
 * - wersje zasobu (`resourceVersion`) rosną przy kolejnych zmianach tej samej nieobecności (także przy zmianie dat),
 * - wiersz `outbox_events` powstaje w tej samej transakcji co zmiana domenowa (wycofanie transakcji nie zostawia wiersza),
 * - ponowienie po błędzie Core z wykładniczym backoffem oraz oznaczenie `409 CONFLICT` jako trwałego błędu bez danych osobowych w logu,
 * - wysyłka partiami do 50 zdarzeń na żądanie (`publishProductEvents`).
 */
import { hirahrEvents } from "@monorise-team/events";
import { createCoreClient } from "@monorise-team/sdk";
import {
  createFakeCore,
  type CreatedEmployeeWithAccount,
  type FakeCore,
  type FakeOrganizationBuilder,
} from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { uuidv7, withOutboxWorker, withUser } from "@hirahr/db";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as cancelRoute from "@/app/api/v1/leave/requests/[requestId]/cancel/route";
import * as decisionRoute from "@/app/api/v1/leave/requests/[requestId]/decision/route";
import * as requestsRoute from "@/app/api/v1/leave/requests/route";
import * as entitlementRoute from "@/app/api/v1/people/[employeeId]/leave-entitlements/[year]/route";
import {
  OUTBOX_BATCH_SIZE,
  createAbsenceOutboxRunner,
  recordAbsenceTransition,
  resetAbsenceOutboxRunnerForTests,
} from "@/server/absence-events";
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
  requestMachineToken,
} from "@/server/core-machine";
import { getDb } from "@/server/db";
import { generateKeyEntry } from "@/server/field-encryption";
import { invalidatePermissionCache } from "@/server/permissions";
import { createFakeCoreWithUnitsFetch } from "./helpers/fake-core-units";

const API = "http://hira.localhost:3600";
const BASE = `${API}/api/v1`;
const FAKE_CORE_URL = "http://core.absence-events.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const TIMOTIME_CLIENT_ID = "timotime-web";
const TIMOTIME_CLIENT_SECRET = "sekret-timotime-tylko-do-testow";
const YEAR = 2098;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- w testach czytamy kopertę JSON swobodnie
type TestEnvelope = { data: any; meta: any; error: any };

function call<P>(
  handler: (request: NextRequest, context: { params: Promise<P> }) => Promise<Response>,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
  params = {} as P,
) {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { host: "hira.localhost:3600" };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  const request = new NextRequest(`${BASE}${path}`, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return handler(request, { params: Promise.resolve(params) }).then(async (response) => ({
    status: response.status,
    body: (await response.json()) as TestEnvelope,
  }));
}

let fakeCore: FakeCore;
let acme: FakeOrganizationBuilder;
const organizations: string[] = [];
let ewa: CreatedEmployeeWithAccount;
let kasia: CreatedEmployeeWithAccount;
let jan: CreatedEmployeeWithAccount;
let anna: CreatedEmployeeWithAccount;

async function tokenFor(employee: CreatedEmployeeWithAccount): Promise<string> {
  return acme.signUserToken(employee.accountId, { audience: API });
}

async function setEntitlement(employee: CreatedEmployeeWithAccount, entitledDays: number, year = YEAR) {
  const response = await call(
    entitlementRoute.PUT,
    `/people/${employee.employeeId}/leave-entitlements/${year}`,
    { method: "PUT", token: await tokenFor(ewa), body: { baseDays: 26, entitledDays } },
    { employeeId: employee.employeeId, year: String(year) },
  );
  expect(response.status).toBe(200);
}

async function createRequest(
  actor: CreatedEmployeeWithAccount,
  body: { type: string; startDate: string; endDate: string; employeeId?: string; note?: string },
) {
  return call(requestsRoute.POST, "/leave/requests", { method: "POST", token: await tokenFor(actor), body });
}

async function decide(
  actor: CreatedEmployeeWithAccount,
  requestId: string,
  decision: "APPROVE" | "REJECT",
  note?: string,
) {
  return call(
    decisionRoute.POST,
    `/leave/requests/${requestId}/decision`,
    { method: "POST", token: await tokenFor(actor), body: { decision, ...(note ? { note } : {}) } },
    { requestId },
  );
}

async function cancel(actor: CreatedEmployeeWithAccount, requestId: string) {
  return call(
    cancelRoute.POST,
    `/leave/requests/${requestId}/cancel`,
    { method: "POST", token: await tokenFor(actor) },
    { requestId },
  );
}

/** Zamyka zdarzenia tylko firm z tego pliku: inne pliki testów działają równolegle na tej samej bazie. */
async function clearPendingOutboxRows(): Promise<void> {
  await withOutboxWorker(getDb(), (tx) =>
    tx.outboxEvent.updateMany({
      where: { organizationId: { in: organizations }, publishedAt: null, failedAt: null },
      data: { failedAt: new Date(), lastError: "Cleaned up by test harness" },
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
      {
        key: "timotime",
        clientId: TIMOTIME_CLIENT_ID,
        clientSecret: TIMOTIME_CLIENT_SECRET,
        scopes: [CORE_EVENTS_READ_SCOPE],
      },
    ],
  });
  process.env.CORE_AUTH_URL = FAKE_CORE_URL;
  process.env.CORE_API_URL = FAKE_CORE_URL;
  process.env.HIRAHR_APP_URL = "http://hirahr.localhost:3600";
  process.env.HIRAHR_FIELD_ENCRYPTION_KEYS = generateKeyEntry("test1");
  delete process.env.HIRAHR_CORE_JWKS;
});

beforeEach(async () => {
  fakeCore.reset();
  setCoreRetryForTests(false);
  invalidatePermissionCache();
  invalidateDirectoryCache();
  resetMachineCoreTokenCache();
  resetAbsenceOutboxRunnerForTests();
  await clearPendingOutboxRows();

  acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
  organizations.push(acme.id);
  acme.grantEntitlement("hirahr");
  acme.grantEntitlement("timotime");

  const krakow = acme.addUnit({ name: "Oddział Kraków", type: "BRANCH" });
  const magazyn = acme.addUnit({ name: "Magazyn", type: "TEAM", parentId: krakow.id });

  const keys = HIRAHR_PERMISSIONS.keys;
  const hrRole = acme.addRole({ name: "Kadry", product: "hirahr", permissions: Object.values(keys) }).id;
  const managerRole = acme.addRole({
    name: "Kierownik",
    product: "hirahr",
    permissions: [keys["employees.read"], keys["leave.request"], keys["leave.approve"]],
  }).id;
  const employeeRole = acme.addRole({ name: "Pracownik", product: "hirahr", permissions: [keys["leave.request"]] }).id;

  ewa = acme.addEmployee({ firstName: "Ewa", lastName: "Kadrowa", email: "ewa@acme.test", products: ["hirahr"] });
  kasia = acme.addEmployee({
    firstName: "Kasia",
    lastName: "Oddziałowa",
    email: "kasia@acme.test",
    products: ["hirahr"],
    unitIds: [krakow.id],
  });
  jan = acme.addEmployee({
    firstName: "Jan",
    lastName: "Kierownik",
    email: "jan@acme.test",
    products: ["hirahr"],
    unitIds: [magazyn.id],
  });
  anna = acme.addEmployee({
    firstName: "Anna",
    lastName: "Nowak",
    email: "anna@acme.test",
    products: ["hirahr"],
    unitIds: [magazyn.id],
  });

  acme.addUnitMember({ unitId: magazyn.id, employeeId: jan.employeeId, role: "LEADER" });

  acme.assignRole({ accountId: ewa.accountId, roleId: hrRole, scope: { type: "ORGANIZATION" } });
  acme.assignRole({ accountId: kasia.accountId, roleId: hrRole, scope: { type: "UNIT", unitId: krakow.id } });
  acme.assignRole({ accountId: jan.accountId, roleId: managerRole, scope: { type: "UNIT", unitId: magazyn.id } });
  acme.assignRole({ accountId: anna.accountId, roleId: employeeRole, scope: { type: "ORGANIZATION" } });

  vi.spyOn(globalThis, "fetch").mockImplementation(createFakeCoreWithUnitsFetch(fakeCore));
});

afterEach(() => {
  vi.restoreAllMocks();
  setCoreRetryForTests();
  resetAbsenceOutboxRunnerForTests();
});

afterAll(async () => {
  await clearPendingOutboxRows();
});

describe("publikacja zdarzeń nieobecności do Core (K-05, ADR-0105)", () => {
  it("akceptacja wniosku emituje hirahr.absence.approved, a wycofanie hirahr.absence.cancelled z rosnącą wersją; odbiorca czyta je z kanału Core", async () => {
    await setEntitlement(anna, 26);

    const created = await createRequest(anna, {
      type: "VACATION",
      startDate: `${YEAR}-12-08`,
      endDate: `${YEAR}-12-12`,
      note: "Wyjazd zimowy",
    });
    expect(created.status).toBe(201);
    const requestId = created.body.data.id as string;

    // Wniosek oczekujący nie emituje żadnego zdarzenia
    expect(fakeCore.publishedEvents()).toEqual([]);
    const pendingOutboxCount = await withUser(getDb(), { organizationId: acme.id, accountId: anna.accountId }, (tx) =>
      tx.outboxEvent.count({ where: { resourceId: requestId } }),
    );
    expect(pendingOutboxCount).toBe(0);

    // Akceptacja kierownika -> hirahr.absence.approved (resourceVersion = 1)
    const approved = await decide(jan, requestId, "APPROVE", "Zgoda");
    expect(approved.status).toBe(200);

    expect(fakeCore.publishedEvents()).toHaveLength(1);
    expect(fakeCore.publishedEvents()[0]).toMatchObject({
      sequence: "1",
      type: "hirahr.absence.approved",
      version: 1,
      source: "hirahr",
      organizationId: acme.id,
      resourceType: "absence",
      resourceId: requestId,
      resourceVersion: 1,
      data: {
        employeeId: anna.employeeId,
        startDate: `${YEAR}-12-08`,
        endDate: `${YEAR}-12-12`,
      },
    });
    expect(Object.keys(fakeCore.publishedEvents()[0]!.data).sort()).toEqual(["employeeId", "endDate", "startDate"]);

    // Wycofanie zaakceptowanego wniosku -> hirahr.absence.cancelled (resourceVersion = 2)
    const cancelled = await cancel(anna, requestId);
    expect(cancelled.status).toBe(200);

    expect(fakeCore.publishedEvents()).toHaveLength(2);
    expect(fakeCore.publishedEvents()[1]).toMatchObject({
      sequence: "2",
      type: "hirahr.absence.cancelled",
      version: 1,
      source: "hirahr",
      organizationId: acme.id,
      resourceType: "absence",
      resourceId: requestId,
      resourceVersion: 2,
      data: {
        employeeId: anna.employeeId,
        startDate: `${YEAR}-12-08`,
        endDate: `${YEAR}-12-12`,
      },
    });

    // Oba wiersze outboxu są oznaczone jako opublikowane w bazie HiraHR
    const outboxRows = await withUser(getDb(), { organizationId: acme.id, accountId: anna.accountId }, (tx) =>
      tx.outboxEvent.findMany({
        where: { resourceId: requestId },
        orderBy: { resourceVersion: "asc" },
      }),
    );
    expect(outboxRows).toHaveLength(2);
    expect(outboxRows.map((row) => row.resourceVersion)).toEqual([1, 2]);
    expect(outboxRows.every((row) => row.publishedAt !== null && row.failedAt === null)).toBe(true);

    // Odbiorca (np. TimoTime) widzi oba zdarzenia w swoim kanale GET /core/v1/products/timotime/events, a HiraHR nie widzi własnych
    const timotimeToken = await requestMachineToken({
      coreAuthUrl: FAKE_CORE_URL,
      coreApiUrl: FAKE_CORE_URL,
      clientId: TIMOTIME_CLIENT_ID,
      clientSecret: TIMOTIME_CLIENT_SECRET,
      scope: CORE_EVENTS_READ_SCOPE,
    });
    const timotimeCore = createCoreClient({
      baseUrl: FAKE_CORE_URL,
      getAccessToken: () => timotimeToken.accessToken,
    });
    const feedPage = await timotimeCore.listProductEvents({ path: { productKey: "timotime" } });
    expect(feedPage.items).toHaveLength(2);
    expect(hirahrEvents.parse(feedPage.items[0]!)).toMatchObject({
      status: "known",
      event: { type: "hirahr.absence.approved", resourceId: requestId, resourceVersion: 1 },
    });
    expect(hirahrEvents.parse(feedPage.items[1]!)).toMatchObject({
      status: "known",
      event: { type: "hirahr.absence.cancelled", resourceId: requestId, resourceVersion: 2 },
    });
  });

  it("wpis kadr i zwolnienie lekarskie emitują hirahr.absence.approved bez rodzaju nieobecności, uwag, imion i adresów e-mail", async () => {
    await setEntitlement(anna, 26);

    const hrVacation = await createRequest(kasia, {
      type: "VACATION",
      startDate: `${YEAR}-04-14`,
      endDate: `${YEAR}-04-18`,
      employeeId: anna.employeeId,
      note: "Wpis urlopu przez kadry",
    });
    expect(hrVacation.status).toBe(201);

    const sickLeave = await createRequest(ewa, {
      type: "SICK",
      startDate: `${YEAR}-05-12`,
      endDate: `${YEAR}-05-15`,
      employeeId: anna.employeeId,
      note: "e-ZLA zwolnienie lekarskie",
    });
    expect(sickLeave.status).toBe(201);

    const events = fakeCore.publishedEvents();
    expect(events).toHaveLength(2);

    for (const event of events) {
      expect(event.type).toBe("hirahr.absence.approved");
      expect(event.resourceType).toBe("absence");
      expect(event.resourceVersion).toBe(1);
      expect(Object.keys(event.data).sort()).toEqual(["employeeId", "endDate", "startDate"]);

      const serialized = JSON.stringify(event);
      expect(serialized).not.toContain("SICK");
      expect(serialized).not.toContain("VACATION");
      expect(serialized).not.toContain("e-ZLA");
      expect(serialized).not.toContain("zwolnienie");
      expect(serialized).not.toContain("Anna");
      expect(serialized).not.toContain("Nowak");
      expect(serialized).not.toContain("anna@acme.test");
      expect(serialized).not.toContain("Wpis urlopu");
    }

    // Wycofanie zwolnienia lekarskiego przez kadry -> cancelled (v2), również bez rodzaju
    const cancelledSick = await cancel(ewa, sickLeave.body.data.id as string);
    expect(cancelledSick.status).toBe(200);
    expect(fakeCore.publishedEvents()).toHaveLength(3);
    expect(fakeCore.publishedEvents()[2]).toMatchObject({
      type: "hirahr.absence.cancelled",
      resourceId: sickLeave.body.data.id,
      resourceVersion: 2,
      data: {
        employeeId: anna.employeeId,
        startDate: `${YEAR}-05-12`,
        endDate: `${YEAR}-05-15`,
      },
    });
    expect(JSON.stringify(fakeCore.publishedEvents()[2])).not.toContain("SICK");
  });

  it("oczekujące, odrzucone i wycofane przed akceptacją wnioski nigdy nie emitują zdarzeń", async () => {
    await setEntitlement(anna, 26);

    const toReject = await createRequest(anna, {
      type: "VACATION",
      startDate: `${YEAR}-06-02`,
      endDate: `${YEAR}-06-04`,
    });
    expect(toReject.status).toBe(201);
    const rejected = await decide(jan, toReject.body.data.id as string, "REJECT", "Zamknięcie miesiąca");
    expect(rejected.status).toBe(200);

    const toWithdraw = await createRequest(anna, {
      type: "VACATION",
      startDate: `${YEAR}-06-09`,
      endDate: `${YEAR}-06-11`,
    });
    expect(toWithdraw.status).toBe(201);
    const withdrawn = await cancel(anna, toWithdraw.body.data.id as string);
    expect(withdrawn.status).toBe(200);

    expect(fakeCore.publishedEvents()).toEqual([]);
    expect(fakeCore.calls("publishProductEvents")).toBe(0);

    const totalOutboxForAnna = await withUser(getDb(), { organizationId: acme.id, accountId: anna.accountId }, (tx) =>
      tx.outboxEvent.count({
        where: { resourceId: { in: [toReject.body.data.id as string, toWithdraw.body.data.id as string] } },
      }),
    );
    expect(totalOutboxForAnna).toBe(0);
  });

  it("zmiana dat obowiązującej nieobecności emituje nowe approved z tym samym resourceId i wyższym resourceVersion", async () => {
    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const absenceId = uuidv7();

    await withUser(getDb(), actor, async (tx) => {
      await recordAbsenceTransition(tx, {
        previous: null,
        next: {
          id: absenceId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          startDate: `${YEAR}-07-07`,
          endDate: `${YEAR}-07-09`,
          effective: true,
        },
      });
    });
    await withUser(getDb(), actor, async (tx) => {
      await recordAbsenceTransition(tx, {
        previous: {
          id: absenceId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          startDate: `${YEAR}-07-07`,
          endDate: `${YEAR}-07-09`,
          effective: true,
        },
        next: {
          id: absenceId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          startDate: `${YEAR}-07-08`,
          endDate: `${YEAR}-07-11`,
          effective: true,
        },
      });
    });
    await withUser(getDb(), actor, async (tx) => {
      await recordAbsenceTransition(tx, {
        previous: {
          id: absenceId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          startDate: `${YEAR}-07-08`,
          endDate: `${YEAR}-07-11`,
          effective: true,
        },
        next: null,
      });
    });

    const summary = await createAbsenceOutboxRunner({ organizationId: acme.id }).runOnce();
    expect(summary).toMatchObject({ batches: 1, fetched: 3, published: 3, failed: [] });

    expect(fakeCore.publishedEvents()).toEqual([
      expect.objectContaining({
        type: "hirahr.absence.approved",
        resourceId: absenceId,
        resourceVersion: 1,
        data: { employeeId: anna.employeeId, startDate: `${YEAR}-07-07`, endDate: `${YEAR}-07-09` },
      }),
      expect.objectContaining({
        type: "hirahr.absence.approved",
        resourceId: absenceId,
        resourceVersion: 2,
        data: { employeeId: anna.employeeId, startDate: `${YEAR}-07-08`, endDate: `${YEAR}-07-11` },
      }),
      expect.objectContaining({
        type: "hirahr.absence.cancelled",
        resourceId: absenceId,
        resourceVersion: 3,
        data: { employeeId: anna.employeeId, startDate: `${YEAR}-07-08`, endDate: `${YEAR}-07-11` },
      }),
    ]);
  });

  it("zapisuje wiersz outboxu w tej samej transakcji co zmiana nieobecności, więc wycofanie transakcji nie zostawia wiersza", async () => {
    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const rolledBackId = uuidv7();

    await expect(
      withUser(getDb(), actor, async (tx) => {
        await tx.leaveRequest.create({
          data: {
            id: rolledBackId,
            organizationId: acme.id,
            employeeId: anna.employeeId,
            type: "OTHER",
            startDate: new Date(`${YEAR}-09-01`),
            endDate: new Date(`${YEAR}-09-03`),
            workingDays: 3,
            status: "APPROVED",
            requestedByAccountId: ewa.accountId,
            decidedByAccountId: ewa.accountId,
            decidedAt: new Date(),
          },
        });
        await recordAbsenceTransition(tx, {
          previous: null,
          next: {
            id: rolledBackId,
            organizationId: acme.id,
            employeeId: anna.employeeId,
            startDate: `${YEAR}-09-01`,
            endDate: `${YEAR}-09-03`,
            effective: true,
          },
        });
        expect(await tx.outboxEvent.count({ where: { resourceId: rolledBackId } })).toBe(1);
        throw new Error("Symulowane przerwanie transakcji przed COMMIT");
      }),
    ).rejects.toThrow("Symulowane przerwanie transakcji przed COMMIT");

    const [leaveCount, outboxCount] = await withUser(getDb(), actor, (tx) =>
      Promise.all([
        tx.leaveRequest.count({ where: { id: rolledBackId } }),
        tx.outboxEvent.count({ where: { resourceId: rolledBackId } }),
      ]),
    );
    expect(leaveCount).toBe(0);
    expect(outboxCount).toBe(0);
    expect(fakeCore.publishedEvents()).toEqual([]);
  });

  it("ponawia wysyłkę z wykładniczym backoffem po błędzie Core, a przy 409 CONFLICT oznacza wiersz jako trwały błąd bez danych osobowych", async () => {
    await setEntitlement(anna, 26);

    // 1. Przejściowa awaria Core (503) przy pierwszym wysłaniu po zatwierdzeniu transakcji
    fakeCore.failNext("publishProductEvents", { status: 503 });
    const created = await createRequest(kasia, {
      type: "VACATION",
      startDate: `${YEAR}-10-06`,
      endDate: `${YEAR}-10-08`,
      employeeId: anna.employeeId,
    });
    expect(created.status).toBe(201);
    const requestId = created.body.data.id as string;

    expect(fakeCore.publishedEvents()).toEqual([]);

    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const afterFailure = await withUser(getDb(), actor, (tx) =>
      tx.outboxEvent.findFirstOrThrow({ where: { resourceId: requestId } }),
    );
    expect(afterFailure.publishedAt).toBeNull();
    expect(afterFailure.failedAt).toBeNull();
    expect(afterFailure.attempts).toBe(1);
    expect(afterFailure.nextAttemptAt.getTime()).toBeGreaterThan(afterFailure.occurredAt.getTime());
    expect(afterFailure.lastError).toContain("HTTP 503");

    // Przed upływem backoffu wiersz nie jest jeszcze pobierany
    const beforeBackoff = await createAbsenceOutboxRunner({
      organizationId: acme.id,
      now: () => new Date(afterFailure.nextAttemptAt.getTime() - 10),
    }).runOnce();
    expect(beforeBackoff).toMatchObject({ fetched: 0, published: 0 });
    expect(fakeCore.publishedEvents()).toEqual([]);

    // Po upływie backoffu ponowienie dostarcza zdarzenie do Core i zapisuje publishedAt
    const afterBackoff = await createAbsenceOutboxRunner({
      organizationId: acme.id,
      now: () => new Date(afterFailure.nextAttemptAt.getTime() + 10),
    }).runOnce();
    expect(afterBackoff).toMatchObject({ batches: 1, fetched: 1, published: 1, failed: [] });
    expect(fakeCore.publishedEvents()).toHaveLength(1);
    expect(fakeCore.publishedEvents()[0]).toMatchObject({
      id: afterFailure.id,
      type: "hirahr.absence.approved",
      resourceId: requestId,
      resourceVersion: 1,
    });

    const delivered = await withUser(getDb(), actor, (tx) =>
      tx.outboxEvent.findUniqueOrThrow({ where: { id: afterFailure.id } }),
    );
    expect(delivered.publishedAt).not.toBeNull();
    expect(delivered.failedAt).toBeNull();
    expect(delivered.lastError).toBeNull();

    // 2. Błąd 409 CONFLICT (ten sam id zdarzenia z inną treścią w Core) -> oznaczenie failed_at i log bez danych osobowych
    const conflictAbsenceId = uuidv7();
    const conflictEnvelope = await withUser(getDb(), actor, (tx) =>
      recordAbsenceTransition(tx, {
        previous: null,
        next: {
          id: conflictAbsenceId,
          organizationId: acme.id,
          employeeId: anna.employeeId,
          startDate: `${YEAR}-11-03`,
          endDate: `${YEAR}-11-05`,
          effective: true,
        },
      }),
    );
    expect(conflictEnvelope).not.toBeNull();

    // Wstawiamy w Core zdarzenie o tym samym id, lecz innych datach -> Core zwróci 409 przy próbie publikacji
    fakeCore.appendEvent({
      ...conflictEnvelope!,
      data: {
        employeeId: anna.employeeId,
        startDate: `${YEAR}-11-03`,
        endDate: `${YEAR}-11-07`,
      },
    });

    const permanentLogs: string[] = [];
    const conflictRun = await createAbsenceOutboxRunner({
      organizationId: acme.id,
      logPermanentError: (msg) => permanentLogs.push(msg),
    }).runOnce();
    expect(conflictRun).toMatchObject({
      batches: 1,
      fetched: 1,
      published: 0,
      failed: [{ id: conflictEnvelope!.id, reason: "publish_failed" }],
    });

    const failedRow = await withUser(getDb(), actor, (tx) =>
      tx.outboxEvent.findUniqueOrThrow({ where: { id: conflictEnvelope!.id } }),
    );
    expect(failedRow.publishedAt).toBeNull();
    expect(failedRow.failedAt).not.toBeNull();
    expect(failedRow.lastError).toContain("HTTP 409");

    expect(permanentLogs).toHaveLength(1);
    expect(permanentLogs[0]).toContain(conflictEnvelope!.id);
    expect(permanentLogs[0]).toContain("HTTP 409");
    expect(permanentLogs[0]).not.toContain("Anna");
    expect(permanentLogs[0]).not.toContain("Nowak");
    expect(permanentLogs[0]).not.toContain("anna@acme.test");
    expect(permanentLogs[0]).not.toContain(anna.employeeId);

    // Kolejny przebieg nie ponawia trwale błędnego wiersza
    const afterConflict = await createAbsenceOutboxRunner({ organizationId: acme.id }).runOnce();
    expect(afterConflict).toMatchObject({ batches: 0, fetched: 0, published: 0 });
  });

  it("wysyła oczekujące zdarzenia w partiach najwyżej po 50 kopert na jedno wywołanie publishProductEvents", async () => {
    const actor = { organizationId: acme.id, accountId: ewa.accountId };
    const totalEvents = OUTBOX_BATCH_SIZE + 15; // 65 zdarzeń -> 50 + 15
    const baseTime = Date.parse("2026-12-03T08:00:00.000Z");

    await withUser(getDb(), actor, async (tx) => {
      for (let index = 0; index < totalEvents; index += 1) {
        const occurredAt = new Date(baseTime + index * 10);
        await recordAbsenceTransition(tx, {
          previous: null,
          next: {
            id: uuidv7(),
            organizationId: acme.id,
            employeeId: anna.employeeId,
            startDate: `${YEAR}-03-03`,
            endDate: `${YEAR}-03-05`,
            effective: true,
          },
          occurredAt,
        });
      }
    });

    fakeCore.resetCalls();
    const summary = await createAbsenceOutboxRunner({
      organizationId: acme.id,
      now: () => new Date(baseTime + 60_000),
    }).runOnce();

    expect(summary).toEqual({
      batches: 2,
      fetched: totalEvents,
      published: totalEvents,
      failed: [],
    });
    expect(fakeCore.calls("publishProductEvents")).toBe(2);
    expect(fakeCore.publishedEvents()).toHaveLength(totalEvents);

    const remainingPending = await withUser(getDb(), actor, (tx) =>
      tx.outboxEvent.count({ where: { publishedAt: null } }),
    );
    expect(remainingPending).toBe(0);
  });
});
