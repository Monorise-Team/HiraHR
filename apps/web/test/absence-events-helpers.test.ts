/**
 * Testy jednostkowe czystych pomocników integracji K-05 (`absence-events.ts`) i konfiguracji
 * `HIRAHR_OUTBOX_INTERVAL_MS`. Działają bez bazy danych i bez kopii magazynu w pamięci.
 */
import { hirahrAbsenceApproved, hirahrAbsenceCancelled, hirahrEvents, toOutboxRecord } from "@monorise-team/events";
import { CoreApiError } from "@monorise-team/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ABSENCE_EVENT_SOURCE,
  ABSENCE_RESOURCE_TYPE,
  DEFAULT_OUTBOX_BASE_BACKOFF_MS,
  DEFAULT_OUTBOX_MAX_BACKOFF_MS,
  computeOutboxBackoffMs,
  describeOutboxError,
  resolveAbsenceEventSpec,
  startAbsenceOutboxPolling,
  type AbsenceEventState,
} from "@/server/absence-events";
import { config } from "@/server/config";
import { CoreMachineTokenError } from "@/server/core-machine";

const ORG_ID = "019a0000-0000-7000-8000-000000000001";
const EMP_ID = "019a0000-0000-7000-8000-000000000101";
const ABSENCE_ID = "019a0000-0000-7000-8000-000000000201";

function state(overrides: Partial<AbsenceEventState> = {}): AbsenceEventState {
  return {
    id: ABSENCE_ID,
    organizationId: ORG_ID,
    employeeId: EMP_ID,
    startDate: "2098-12-07",
    endDate: "2098-12-11",
    effective: true,
    ...overrides,
  };
}

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env = { ...originalEnv };
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe("wyznaczanie zdarzeń zmiany nieobecności (resolveAbsenceEventSpec)", () => {
  it("emituje approved dla nowej obowiązującej nieobecności, akceptacji wniosku i zmiany dat obowiązującej nieobecności", () => {
    // Wpis kadr / zwolnienie lekarskie (od razu APPROVED)
    expect(resolveAbsenceEventSpec({ previous: null, next: state({ effective: true }) })).toEqual({
      kind: "approved",
      organizationId: ORG_ID,
      resourceId: ABSENCE_ID,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });

    // Akceptacja oczekującego wniosku (PENDING -> APPROVED)
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: false }),
        next: state({ effective: true }),
      }),
    ).toEqual({
      kind: "approved",
      organizationId: ORG_ID,
      resourceId: ABSENCE_ID,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });

    // Zmiana dat obowiązującej nieobecności -> nowe zdarzenie approved z nowymi datami
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: true, startDate: "2098-12-07", endDate: "2098-12-11" }),
        next: state({ effective: true, startDate: "2098-12-08", endDate: "2098-12-12" }),
      }),
    ).toEqual({
      kind: "approved",
      organizationId: ORG_ID,
      resourceId: ABSENCE_ID,
      data: { employeeId: EMP_ID, startDate: "2098-12-08", endDate: "2098-12-12" },
    });
  });

  it("emituje cancelled z dotychczasowymi datami, gdy obowiązująca nieobecność przestaje obowiązywać", () => {
    // Wycofanie albo odrzucenie po zatwierdzeniu
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: true, startDate: "2098-12-07", endDate: "2098-12-11" }),
        next: state({ effective: false, startDate: "2098-12-07", endDate: "2098-12-11" }),
      }),
    ).toEqual({
      kind: "cancelled",
      organizationId: ORG_ID,
      resourceId: ABSENCE_ID,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });

    // Usunięcie obowiązującej nieobecności
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: true, startDate: "2098-12-07", endDate: "2098-12-11" }),
        next: null,
      }),
    ).toEqual({
      kind: "cancelled",
      organizationId: ORG_ID,
      resourceId: ABSENCE_ID,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });
  });

  it("nigdy nie emituje zdarzeń dla wniosków oczekujących, odrzuconych ani przy braku zmiany dat", () => {
    expect(resolveAbsenceEventSpec({ previous: null, next: state({ effective: false }) })).toBeNull();
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: false }),
        next: state({ effective: false }),
      }),
    ).toBeNull();
    expect(resolveAbsenceEventSpec({ previous: state({ effective: false }), next: null })).toBeNull();
    expect(
      resolveAbsenceEventSpec({
        previous: state({ effective: true }),
        next: state({ effective: true }),
      }),
    ).toBeNull();
  });

  it("tworzy koperty zgodne z katalogiem hirahrEvents i minimum danych (bez rodzaju nieobecności)", () => {
    const approved = hirahrAbsenceApproved.create({
      source: ABSENCE_EVENT_SOURCE,
      organizationId: ORG_ID,
      resourceType: ABSENCE_RESOURCE_TYPE,
      resourceId: ABSENCE_ID,
      resourceVersion: 1,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });
    const cancelled = hirahrAbsenceCancelled.create({
      source: ABSENCE_EVENT_SOURCE,
      organizationId: ORG_ID,
      resourceType: ABSENCE_RESOURCE_TYPE,
      resourceId: ABSENCE_ID,
      resourceVersion: 2,
      data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
    });

    expect(hirahrEvents.parse(approved)).toMatchObject({
      status: "known",
      event: {
        type: "hirahr.absence.approved",
        source: "hirahr",
        resourceType: "absence",
        resourceId: ABSENCE_ID,
        resourceVersion: 1,
        data: { employeeId: EMP_ID, startDate: "2098-12-07", endDate: "2098-12-11" },
      },
    });
    expect(hirahrEvents.parse(cancelled)).toMatchObject({
      status: "known",
      event: {
        type: "hirahr.absence.cancelled",
        source: "hirahr",
        resourceType: "absence",
        resourceId: ABSENCE_ID,
        resourceVersion: 2,
      },
    });
    expect(Object.keys(toOutboxRecord(approved).payload).sort()).toEqual(["employeeId", "endDate", "startDate"]);
  });
});

describe("backoff i sanitacja błędów outboxu (computeOutboxBackoffMs, describeOutboxError)", () => {
  it("wylicza wykładniczy backoff od 1 s z górnym limitem 5 minut", () => {
    expect(computeOutboxBackoffMs(1)).toBe(DEFAULT_OUTBOX_BASE_BACKOFF_MS);
    expect(computeOutboxBackoffMs(2)).toBe(2_000);
    expect(computeOutboxBackoffMs(3)).toBe(4_000);
    expect(computeOutboxBackoffMs(4)).toBe(8_000);
    expect(computeOutboxBackoffMs(20)).toBe(DEFAULT_OUTBOX_MAX_BACKOFF_MS);
    expect(computeOutboxBackoffMs(3, { baseBackoffMs: 50, maxBackoffMs: 120 })).toBe(120);
    expect(computeOutboxBackoffMs(1, { baseBackoffMs: 0, maxBackoffMs: 1000 })).toBe(0);
  });

  it("opisuje błędy bez treści wiadomości mogących zawierać dane osobowe ani sekretów", () => {
    const coreConflict = new CoreApiError({
      status: 409,
      code: "CONFLICT",
      message: "Anna Nowak anna@acme.test e-ZLA",
      requestId: "req_409_test",
    });
    const descConflict = describeOutboxError(coreConflict);
    expect(descConflict).toBe("CoreApiError (HTTP 409, CONFLICT, requestId=req_409_test)");
    expect(descConflict).not.toContain("Anna");
    expect(descConflict).not.toContain("anna@acme.test");
    expect(descConflict).not.toContain("e-ZLA");

    const tokenErr = new CoreMachineTokenError("Sekret tajny Anna Nowak", {
      status: 401,
      code: "invalid_client",
    });
    const descToken = describeOutboxError(tokenErr);
    expect(descToken).toBe("CoreMachineTokenError (HTTP 401, invalid_client)");
    expect(descToken).not.toContain("Sekret");
    expect(descToken).not.toContain("Anna");

    const genericErr = new TypeError("connect ECONNREFUSED dla anna@acme.test");
    expect(describeOutboxError(genericErr)).toBe("TypeError");
    expect(describeOutboxError("surowy napis z danymi")).toBe("UnknownError");
  });
});

describe("konfiguracja HIRAHR_OUTBOX_INTERVAL_MS i strażnik pollera", () => {
  it("domyślnie wynosi 5000 w trybie development i 0 w pozostałych środowiskach oraz odrzuca błędne wartości", () => {
    delete process.env.HIRAHR_OUTBOX_INTERVAL_MS;

    vi.stubEnv("NODE_ENV", "development");
    expect(config.outboxIntervalMs).toBe(5000);

    vi.stubEnv("NODE_ENV", "production");
    expect(config.outboxIntervalMs).toBe(0);

    vi.stubEnv("NODE_ENV", "test");
    expect(config.outboxIntervalMs).toBe(0);

    process.env.HIRAHR_OUTBOX_INTERVAL_MS = "3000";
    expect(config.outboxIntervalMs).toBe(3000);

    process.env.HIRAHR_OUTBOX_INTERVAL_MS = "0";
    expect(config.outboxIntervalMs).toBe(0);

    for (const invalid of ["abc", "-50", "1.5", "500ms", "NaN"]) {
      process.env.HIRAHR_OUTBOX_INTERVAL_MS = invalid;
      expect(config.outboxIntervalMs).toBe(0);
    }
  });

  it("nic nie uruchamia przy interwale 0", () => {
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.HIRAHR_OUTBOX_INTERVAL_MS;
    const stop = startAbsenceOutboxPolling();
    expect(typeof stop).toBe("function");
    stop();
  });
});
