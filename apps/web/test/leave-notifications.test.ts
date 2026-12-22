/**
 * Testy jednostkowe i integracyjne (z atrapą Core, bez PostgreSQL) powiadomień e-mail
 * o urlopach i nieobecnościach (`apps/web/src/server/leave-notifications.ts`).
 */
import type { PermissionSnapshot } from "@monorise-team/permissions";
import { CoreApiError } from "@monorise-team/sdk";
import { createFakeCore, type FakeCore, type FakeOrganizationBuilder } from "@monorise-team/testing";
import { HIRAHR_PERMISSIONS } from "@hirahr/contracts";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMachineCoreTokenCache, setCoreRetryForTests } from "@/server/core";
import type { OrganizationDirectory } from "@/server/core-directory";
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
  HIRAHR_LEAVE_NOTIFICATION_CATEGORY,
  buildLeaveActionUrl,
  buildLeaveCancelledByOtherMessage,
  buildLeaveCancelledForApproverMessage,
  buildLeaveDecidedMessage,
  buildLeaveEnteredMessage,
  buildLeaveNotificationIdempotencyKey,
  buildLeaveRequestedMessage,
  notifyLeaveCancelled,
  notifyLeaveDecided,
  notifyLeaveEntered,
  notifyLeaveRequested,
  resolveLeaveApproverAccountIds,
} from "@/server/leave-notifications";
import {
  createFakeCoreWithUnitsFetch,
  type CapturedNotificationRequest,
  type NotificationFault,
} from "./helpers/fake-core-units";

const FAKE_CORE_URL = "http://core.leave-notifications.test";
const CLIENT_ID = "hirahr-web";
const CLIENT_SECRET = "sekret-klienta-tylko-do-testow";
const FAST_RETRY = { attempts: 3, baseDelayMs: 1, maxDelayMs: 5 } as const;

const ORG_ID = "019a0000-0000-7000-8000-000000000001";
const REQUEST_ID = "019a0000-0000-7000-8000-000000000101";
const UNIT_MAGAZYN = "019a0000-0000-7000-8000-000000000010";
const UNIT_LOGISTYKA = "019a0000-0000-7000-8000-000000000011";

const ANNA_EMP = "019a0000-0000-7000-8000-000000000201";
const ANNA_ACC = "019a0000-0000-7000-8000-000000000301";
const JAN_EMP = "019a0000-0000-7000-8000-000000000202";
const JAN_ACC = "019a0000-0000-7000-8000-000000000302";
const MAREK_EMP = "019a0000-0000-7000-8000-000000000203";
const MAREK_ACC = "019a0000-0000-7000-8000-000000000303";
const FORMER_EMP = "019a0000-0000-7000-8000-000000000204";
const FORMER_ACC = "019a0000-0000-7000-8000-000000000304";
const NO_ACC_EMP = "019a0000-0000-7000-8000-000000000205";

function makeSnapshot(
  accountId: string,
  options: { products?: string[]; unitId?: string; permissions?: string[]; orgWide?: boolean } = {},
): PermissionSnapshot {
  const scope = options.orgWide
    ? { type: "ORGANIZATION" as const }
    : { type: "UNIT" as const, unitId: options.unitId ?? UNIT_MAGAZYN };
  return {
    accountId,
    organizationId: ORG_ID,
    authzRevision: 1,
    isOwner: false,
    products: options.products ?? ["hirahr"],
    units: [
      { id: UNIT_MAGAZYN, parentId: null },
      { id: UNIT_LOGISTYKA, parentId: null },
    ],
    grants: (options.permissions ?? [HIRAHR_PERMISSIONS.keys["leave.approve"]]).map((permission) => ({
      permission,
      scope,
    })),
  };
}

function makeDirectory(): OrganizationDirectory {
  const people = new Map([
    [
      ANNA_EMP,
      {
        employeeId: ANNA_EMP,
        firstName: "Anna",
        lastName: "Nowak",
        fullName: "Anna Nowak",
        accountId: ANNA_ACC,
        status: "ACTIVE",
      },
    ],
    [
      JAN_EMP,
      {
        employeeId: JAN_EMP,
        firstName: "Jan",
        lastName: "Kierownik",
        fullName: "Jan Kierownik",
        accountId: JAN_ACC,
        status: "ACTIVE",
      },
    ],
    [
      MAREK_EMP,
      {
        employeeId: MAREK_EMP,
        firstName: "Marek",
        lastName: "Zastępca",
        fullName: "Marek Zastępca",
        accountId: MAREK_ACC,
        status: "ACTIVE",
      },
    ],
    [
      FORMER_EMP,
      {
        employeeId: FORMER_EMP,
        firstName: "Były",
        lastName: "Lider",
        fullName: "Były Lider",
        accountId: FORMER_ACC,
        status: "FORMER",
      },
    ],
    [
      NO_ACC_EMP,
      {
        employeeId: NO_ACC_EMP,
        firstName: "Bez",
        lastName: "Konta",
        fullName: "Bez Konta",
        accountId: null,
        status: "ACTIVE",
      },
    ],
  ]);

  const peopleByAccount = new Map(
    [...people.values()].filter((p) => p.accountId !== null).map((p) => [p.accountId!, p]),
  );

  return {
    people,
    peopleByAccount,
    unitsByEmployee: new Map([
      [ANNA_EMP, [UNIT_MAGAZYN, UNIT_LOGISTYKA]],
      [JAN_EMP, [UNIT_MAGAZYN]],
    ]),
    leadersByUnit: new Map([
      [UNIT_MAGAZYN, [JAN_EMP, ANNA_EMP, FORMER_EMP, NO_ACC_EMP]],
      [UNIT_LOGISTYKA, [JAN_EMP, MAREK_EMP]],
    ]),
    scheduleByEmployee: new Map(),
  };
}

describe("pomocniki treści i parametrów e-maili urlopowych (leave-notifications)", () => {
  it("buduje wiadomość o nowym wniosku z uwagami i bez nich oraz maskuje zwolnienie lekarskie", () => {
    expect(
      buildLeaveRequestedMessage({
        employeeName: "  Anna Nowak  ",
        type: "VACATION",
        startDate: "2098-08-04",
        endDate: "2098-08-08",
        workingDays: 5,
        note: "Wyjazd rodzinny",
      }),
    ).toEqual({
      title: "Wniosek urlopowy do akceptacji: Anna Nowak",
      body: "Anna Nowak składa wniosek: Urlop wypoczynkowy, 4 sierpnia – 8 sierpnia 2098 (5 dni pracy). Uwagi: „Wyjazd rodzinny”.",
    });

    expect(
      buildLeaveRequestedMessage({
        employeeName: "Anna Nowak",
        type: "ON_DEMAND",
        startDate: "2098-08-04",
        endDate: "2098-08-04",
        workingDays: 1,
        note: "   ",
      }),
    ).toEqual({
      title: "Wniosek urlopowy do akceptacji: Anna Nowak",
      body: "Anna Nowak składa wniosek: Urlop na żądanie, 4 sierpnia 2098 (1 dzień pracy).",
    });

    // Zwolnienie lekarskie nigdy nie ujawnia rodzaju ani uwag liderowi
    expect(
      buildLeaveRequestedMessage({
        employeeName: "Anna Nowak",
        type: "SICK",
        startDate: "2098-02-03",
        endDate: "2098-02-05",
        workingDays: 3,
        note: "Poufna diagnoza z e-ZLA",
      }),
    ).toEqual({
      title: "Wniosek urlopowy do akceptacji: Anna Nowak",
      body: "Anna Nowak składa wniosek: Nieobecność, 3 lutego – 5 lutego 2098 (3 dni pracy).",
    });
  });

  it("buduje wiadomość o decyzji (akceptacja/odrzucenie), pomija brakującego rozpatrującego i pokazuje uzasadnienie", () => {
    expect(
      buildLeaveDecidedMessage({
        type: "VACATION",
        startDate: "2098-08-04",
        endDate: "2098-08-08",
        workingDays: 5,
        decision: "APPROVED",
        deciderName: "Jan Kierownik",
        decisionNote: "Miłego wypoczynku",
      }),
    ).toEqual({
      title: "Urlop zaakceptowany",
      body: "Urlop wypoczynkowy, 4 sierpnia – 8 sierpnia 2098 (5 dni pracy). Decyzja: Jan Kierownik. Uzasadnienie: „Miłego wypoczynku”.",
    });

    const rejectedWithoutName = buildLeaveDecidedMessage({
      type: "UNPAID",
      startDate: "2098-12-30",
      endDate: "2099-01-03",
      workingDays: 3,
      decision: "REJECTED",
      deciderName: null,
      decisionNote: "Zamknięcie roku",
    });
    expect(rejectedWithoutName).toEqual({
      title: "Wniosek urlopowy odrzucony",
      body: "Urlop bezpłatny, 30 grudnia 2098 – 3 stycznia 2099 (3 dni pracy). Uzasadnienie: „Zamknięcie roku”.",
    });
    expect(rejectedWithoutName.body.toLowerCase()).not.toContain("nieznana");
  });

  it("buduje wiadomość o wpisie kadr (z jawnym zwolnieniem lekarskim) oraz o wycofaniu", () => {
    expect(
      buildLeaveEnteredMessage({
        type: "SICK",
        startDate: "2098-02-03",
        endDate: "2098-02-05",
        workingDays: 3,
        actorName: "Ewa Kadrowa",
      }),
    ).toEqual({
      title: "Kadry wpisały Twoją nieobecność",
      body: "Zwolnienie lekarskie, 3 lutego – 5 lutego 2098 (3 dni pracy). Wpis: Ewa Kadrowa.",
    });

    expect(
      buildLeaveEnteredMessage({
        type: "VACATION",
        startDate: "2026-12-21",
        endDate: "2026-12-31",
        workingDays: 7,
        actorName: null,
      }),
    ).toEqual({
      title: "Kadry wpisały Twoją nieobecność",
      body: "Urlop wypoczynkowy, 21 grudnia – 31 grudnia 2026 (7 dni pracy).",
    });

    expect(
      buildLeaveCancelledByOtherMessage({
        type: "SICK",
        startDate: "2098-02-03",
        endDate: "2098-02-05",
        actorName: "Ewa Kadrowa",
      }),
    ).toEqual({
      title: "Wycofano Twoją nieobecność",
      body: "Zwolnienie lekarskie, 3 lutego – 5 lutego 2098. Wycofanie: Ewa Kadrowa.",
    });

    expect(
      buildLeaveCancelledByOtherMessage({
        type: "VACATION",
        startDate: "2098-08-04",
        endDate: "2098-08-08",
        actorName: undefined,
      }),
    ).toEqual({
      title: "Wycofano Twoją nieobecność",
      body: "Urlop wypoczynkowy, 4 sierpnia – 8 sierpnia 2098.",
    });

    expect(
      buildLeaveCancelledForApproverMessage({
        employeeName: "Anna Nowak",
        type: "SICK",
        startDate: "2098-02-03",
        endDate: "2098-02-05",
        workingDays: 3,
      }),
    ).toEqual({
      title: "Urlop wycofany: Anna Nowak",
      body: "Zaakceptowany urlop został wycofany: Nieobecność, 3 lutego – 5 lutego 2098 (3 dni pracy).",
    });
  });

  it("buduje deterministyczne klucze idempotencji ASCII <= 255 znaków oraz adres widoku urlopów", () => {
    const requestedKey = buildLeaveNotificationIdempotencyKey({
      event: "requested",
      requestId: REQUEST_ID,
      recipientAccountId: JAN_ACC,
    });
    const approvedKey = buildLeaveNotificationIdempotencyKey({
      event: "decided",
      requestId: REQUEST_ID,
      recipientAccountId: ANNA_ACC,
      decision: "APPROVED",
    });
    const rejectedKey = buildLeaveNotificationIdempotencyKey({
      event: "decided",
      requestId: REQUEST_ID,
      recipientAccountId: ANNA_ACC,
      decision: "REJECTED",
    });

    expect(requestedKey).toBe(`hirahr:leave:requested:${REQUEST_ID}:${JAN_ACC}`);
    expect(approvedKey).toBe(`hirahr:leave:decided:${REQUEST_ID}:${ANNA_ACC}:APPROVED`);
    expect(rejectedKey).toBe(`hirahr:leave:decided:${REQUEST_ID}:${ANNA_ACC}:REJECTED`);
    for (const key of [requestedKey, approvedKey, rejectedKey]) {
      expect(key.length).toBeGreaterThanOrEqual(1);
      expect(key.length).toBeLessThanOrEqual(255);
      expect(/^[\x21-\x7E]+$/.test(key)).toBe(true);
    }

    expect(buildLeaveActionUrl("http://hirahr.localhost:3600")).toBe("http://hirahr.localhost:3600/#urlopy");
    expect(buildLeaveActionUrl("https://hirahr.monorise.studio/sciezka?a=1")).toBe(
      "https://hirahr.monorise.studio/#urlopy",
    );
    expect(buildLeaveActionUrl("niepoprawny-adres")).toBeNull();
    expect(buildLeaveActionUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("adresaci i best-effort wysyłka e-maili (leave-notifications)", () => {
  it("wyznacza wyłącznie aktywnych liderów z canDecide, bez duplikatów i samej osoby", async () => {
    const directory = makeDirectory();
    const warnings: string[] = [];

    const approvers = await resolveLeaveApproverAccountIds(
      { organizationId: ORG_ID, personEmployeeId: ANNA_EMP, directory },
      {
        warn: (msg) => warnings.push(msg),
        getPermissionSnapshot: async ({ accountId }) => {
          if (accountId === JAN_ACC) return makeSnapshot(JAN_ACC, { unitId: UNIT_MAGAZYN });
          // Marek jest liderem Logistyki, ale nie ma uprawnienia leave.approve
          return makeSnapshot(MAREK_ACC, { permissions: [HIRAHR_PERMISSIONS.keys["employees.read"]] });
        },
      },
    );

    expect(approvers).toEqual([JAN_ACC]);
    expect(warnings).toEqual([]);

    // Gdy pobranie migawki jednego lidera zawiedzie, drugi uprawniony lider i tak dostaje powiadomienie
    const partialApprovers = await resolveLeaveApproverAccountIds(
      { organizationId: ORG_ID, personEmployeeId: ANNA_EMP, directory },
      {
        warn: (msg) => warnings.push(msg),
        getPermissionSnapshot: async ({ accountId }) => {
          if (accountId === JAN_ACC) throw new Error("Core timeout");
          return makeSnapshot(MAREK_ACC, { unitId: UNIT_LOGISTYKA });
        },
      },
    );

    expect(partialApprovers).toEqual([MAREK_ACC]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain("Jan");
    expect(warnings[0]).not.toContain(JAN_ACC);

    // Lider z rolą, ale bez włączonego HiraHR, nie dostaje e-maila (nie otworzy wniosku)
    const withoutProduct = await resolveLeaveApproverAccountIds(
      { organizationId: ORG_ID, personEmployeeId: ANNA_EMP, directory },
      {
        getPermissionSnapshot: async ({ accountId }) =>
          accountId === JAN_ACC
            ? makeSnapshot(JAN_ACC, { unitId: UNIT_MAGAZYN, products: [] })
            : makeSnapshot(MAREK_ACC, { unitId: UNIT_LOGISTYKA }),
      },
    );
    expect(withoutProduct).toEqual([MAREK_ACC]);
  });

  it("wysyła e-maile w trybie best-effort, pomija akcje na sobie i nigdy nie rzuca przy błędzie Core", async () => {
    const directory = makeDirectory();
    const calls: unknown[] = [];
    const warnings: string[] = [];

    const coreOk = {
      sendNotification: vi.fn(async (input: unknown) => {
        calls.push(input);
        return { id: "notif-1", status: "QUEUED" as const, skipReason: null };
      }),
    };

    const request = {
      id: REQUEST_ID,
      employeeId: ANNA_EMP,
      type: "VACATION" as const,
      startDate: "2098-08-04",
      endDate: "2098-08-08",
      workingDays: 5,
      note: "Poufna uwaga urlopowa",
      decisionNote: "Zgoda",
    };

    await notifyLeaveRequested(
      { organizationId: ORG_ID, request, directory },
      {
        core: coreOk,
        appUrl: "http://hirahr.localhost:3600",
        getPermissionSnapshot: async ({ accountId }) => makeSnapshot(accountId, { orgWide: true }),
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      path: { organizationId: ORG_ID },
      body: {
        recipientAccountId: JAN_ACC,
        category: HIRAHR_LEAVE_NOTIFICATION_CATEGORY,
        title: "Wniosek urlopowy do akceptacji: Anna Nowak",
        actionUrl: "http://hirahr.localhost:3600/#urlopy",
      },
      headers: { "Idempotency-Key": `hirahr:leave:requested:${REQUEST_ID}:${JAN_ACC}` },
    });

    // Pominięcie: wpis za samego siebie, decyzja za samego siebie, wycofanie własnego PENDING
    calls.length = 0;
    await notifyLeaveEntered(
      { organizationId: ORG_ID, request, actorAccountId: ANNA_ACC, directory },
      { core: coreOk },
    );
    await notifyLeaveDecided(
      { organizationId: ORG_ID, request, decision: "APPROVED", deciderAccountId: ANNA_ACC, directory },
      { core: coreOk },
    );
    await notifyLeaveCancelled(
      {
        organizationId: ORG_ID,
        request,
        previousStatus: "PENDING",
        actorAccountId: ANNA_ACC,
        cancelledBySelf: true,
        directory,
      },
      { core: coreOk },
    );
    expect(calls).toHaveLength(0);

    // Przy niepoprawnym appUrl pomija actionUrl, a przy błędzie Core nie rzuca i nie loguje danych osobowych
    const failingCalls: unknown[] = [];
    const failingCore = {
      sendNotification: vi.fn(async (input: unknown) => {
        failingCalls.push(input);
        throw new CoreApiError({ status: 503, code: "INTERNAL_ERROR", message: "Core down", requestId: "req_err_503" });
      }),
    };
    await expect(
      notifyLeaveDecided(
        { organizationId: ORG_ID, request, decision: "REJECTED", deciderAccountId: JAN_ACC, directory },
        { core: failingCore, appUrl: "invalid-url", warn: (msg) => warnings.push(msg) },
      ),
    ).resolves.toBeUndefined();

    expect(failingCalls).toHaveLength(1);
    expect(failingCalls[0]).not.toHaveProperty("body.actionUrl");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(REQUEST_ID);
    expect(warnings[0]).toContain("HTTP 503");
    expect(warnings[0]).not.toContain("Anna Nowak");
    expect(warnings[0]).not.toContain("Jan Kierownik");
    expect(warnings[0]).not.toContain("Poufna uwaga");
    expect(warnings[0]).not.toContain(ANNA_ACC);
  });
});

describe("wysyłka powiadomień urlopowych przez MonoriseCore (integracja z atrapą Core)", () => {
  let fakeCore: FakeCore;
  let acme: FakeOrganizationBuilder;
  let captured: CapturedNotificationRequest[];
  let faultQueue: NotificationFault[];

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
  });

  beforeEach(() => {
    fakeCore.reset();
    acme = fakeCore.organization({ name: "Acme", domain: "acme.test" });
    acme.grantEntitlement("hirahr");
    captured = [];
    faultQueue = [];

    process.env.CORE_AUTH_URL = FAKE_CORE_URL;
    process.env.CORE_API_URL = FAKE_CORE_URL;
    process.env.HIRAHR_APP_URL = "http://hirahr.localhost:3600";
    resetMachineCoreTokenCache();
    setCoreRetryForTests(FAST_RETRY);

    vi.spyOn(globalThis, "fetch").mockImplementation(
      createFakeCoreWithUnitsFetch(fakeCore, {
        onNotification: (req) => captured.push(req),
        getNotificationFault: () => faultQueue.shift() ?? null,
      }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setCoreRetryForTests();
    resetMachineCoreTokenCache();
  });

  it("wysyła żądanie z tokenem maszynowym, kategorią hirahr.leave i Idempotency-Key oraz ponawia 503", async () => {
    const warnings: string[] = [];
    faultQueue.push({ status: 503 });
    const directory = makeDirectory();

    await notifyLeaveRequested(
      {
        organizationId: acme.id,
        request: {
          id: REQUEST_ID,
          employeeId: ANNA_EMP,
          type: "VACATION",
          startDate: "2098-08-04",
          endDate: "2098-08-08",
          workingDays: 5,
          note: "Urlop letni",
        },
        directory,
      },
      {
        warn: (message) => warnings.push(message),
        getPermissionSnapshot: async ({ accountId }) =>
          accountId === JAN_ACC
            ? makeSnapshot(JAN_ACC, { unitId: UNIT_MAGAZYN })
            : makeSnapshot(accountId, { permissions: [] }),
      },
    );

    expect(warnings).toEqual([]);
    expect(captured).toHaveLength(2);
    const expectedKey = buildLeaveNotificationIdempotencyKey({
      event: "requested",
      requestId: REQUEST_ID,
      recipientAccountId: JAN_ACC,
    });
    expect(captured[0]?.idempotencyKey).toBe(expectedKey);
    expect(captured[1]?.idempotencyKey).toBe(expectedKey);
    expect(captured[1]?.organizationId).toBe(acme.id);
    expect(captured[1]?.body).toEqual({
      recipientAccountId: JAN_ACC,
      category: HIRAHR_LEAVE_NOTIFICATION_CATEGORY,
      title: "Wniosek urlopowy do akceptacji: Anna Nowak",
      body: "Anna Nowak składa wniosek: Urlop wypoczynkowy, 4 sierpnia – 8 sierpnia 2098 (5 dni pracy). Uwagi: „Urlop letni”.",
      actionUrl: "http://hirahr.localhost:3600/#urlopy",
    });
  });
});
