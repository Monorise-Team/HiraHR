/**
 * Testy jednostkowe czystych reguł integracji K-07 (`employment-events-helpers.ts`): łączenie umów w zatrudnienia,
 * uzgadnianie ogłoszeń początku i końca, naprawa powiązania po usunięciu pierwszej umowy, zgodność kopert
 * z `@monorise-team/events` oraz strażnik pollera. Działają bez bazy danych.
 */
import { hirahrEmploymentEnding, hirahrEmploymentStarting, hirahrEvents, toOutboxRecord } from "@monorise-team/events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEmploymentAnnouncementsPolling } from "@/server/employment-events";
import {
  EMPLOYMENT_MAX_GAP_DAYS,
  END_BACKFILL_DAYS,
  END_LEAD_DAYS,
  START_BACKFILL_DAYS,
  addCalendarDays,
  groupContractsIntoEmployments,
  planEmploymentAnnouncements,
  type ContractWindow,
  type EmploymentAnnouncementRow,
} from "@/server/employment-events-helpers";

const ORG_ID = "019a0000-0000-7000-8000-000000000001";
const EMP_ID = "019a0000-0000-7000-8000-000000000101";

const C1 = "019a0000-0000-7000-8000-000000000201";
const C2 = "019a0000-0000-7000-8000-000000000202";
const C3 = "019a0000-0000-7000-8000-000000000203";

const R1 = "019a0000-0000-7000-8000-000000000301";
const R2 = "019a0000-0000-7000-8000-000000000302";

const TODAY = "2026-12-22";

function contract(id: string, startDate: string, endDate: string | null): ContractWindow {
  return { id, startDate, endDate };
}

function row(
  overrides: Partial<EmploymentAnnouncementRow> & { id: string; contractId: string },
): EmploymentAnnouncementRow {
  return {
    announcedStartDate: null,
    announcedLastDay: null,
    nextCheckOn: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

function idSequence(...ids: string[]): () => string {
  let index = 0;
  return () => {
    const next = ids[index++];
    if (!next) throw new Error("Wyczerpano identyfikatory w teście");
    return next;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("grupowanie umów w ciągłe okresy zatrudnienia (groupContractsIntoEmployments)", () => {
  it("zwraca pustą listę dla braku umów i sortuje nieposortowane umowy po dacie rozpoczęcia", () => {
    expect(groupContractsIntoEmployments([])).toEqual([]);
    expect(
      groupContractsIntoEmployments([
        contract(C2, "2026-04-01", "2026-06-30"),
        contract(C1, "2026-01-01", "2026-03-31"),
      ]),
    ).toEqual([{ startDate: "2026-01-01", lastDay: "2026-06-30", contractIds: [C1, C2] }]);
  });

  it("łączy umowy z przerwą do 14 dni (np. weekend) i rozdziela po dłuższej przerwie", () => {
    // Dokładnie 14 dni przerwy -> jedno zatrudnienie
    expect(
      groupContractsIntoEmployments([
        contract(C1, "2026-01-01", "2026-03-31"),
        contract(C2, addCalendarDays("2026-03-31", EMPLOYMENT_MAX_GAP_DAYS), "2026-06-30"),
      ]),
    ).toEqual([{ startDate: "2026-01-01", lastDay: "2026-06-30", contractIds: [C1, C2] }]);

    // 15 dni przerwy -> dwa osobne zatrudnienia
    const secondStart = addCalendarDays("2026-03-31", EMPLOYMENT_MAX_GAP_DAYS + 1);
    expect(
      groupContractsIntoEmployments([
        contract(C1, "2026-01-01", "2026-03-31"),
        contract(C2, secondStart, "2026-06-30"),
      ]),
    ).toEqual([
      { startDate: "2026-01-01", lastDay: "2026-03-31", contractIds: [C1] },
      { startDate: secondStart, lastDay: "2026-06-30", contractIds: [C2] },
    ]);
  });

  it("łączy nachodzące się umowy i ustawia brak końca, gdy dowolna umowa jest bezterminowa", () => {
    expect(
      groupContractsIntoEmployments([contract(C1, "2026-01-01", null), contract(C2, "2026-06-01", "2026-12-31")]),
    ).toEqual([{ startDate: "2026-01-01", lastDay: null, contractIds: [C1, C2] }]);

    expect(
      groupContractsIntoEmployments([
        contract(C1, "2026-01-01", "2026-12-31"),
        contract(C2, "2026-03-01", "2026-06-30"),
      ]),
    ).toEqual([{ startDate: "2026-01-01", lastDay: "2026-12-31", contractIds: [C1, C2] }]);
  });
});

describe("uzgadnianie ogłoszeń zatrudnienia (planEmploymentAnnouncements)", () => {
  it("nowa umowa od przyszłej daty emituje jedno starting i zapisuje wiersz", () => {
    const start = addCalendarDays(TODAY, 14);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, start, null)],
      announcements: [],
      today: TODAY,
      generateId: idSequence(R1),
    });

    expect(plan).toEqual({
      events: [{ kind: "starting", employmentId: R1, startDate: start, cancelled: false }],
      inserts: [{ id: R1, contractId: C1, announcedStartDate: start, announcedLastDay: null, nextCheckOn: null }],
      updates: [],
      deletes: [],
    });
  });

  it("zmiana daty rozpoczęcia emituje starting z nową datą i tym samym identyfikatorem zatrudnienia", () => {
    const oldStart = addCalendarDays(TODAY, 10);
    const newStart = addCalendarDays(TODAY, 20);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, newStart, null)],
      announcements: [row({ id: R1, contractId: C1, announcedStartDate: oldStart })],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [{ kind: "starting", employmentId: R1, startDate: newStart, cancelled: false }],
      inserts: [],
      updates: [{ id: R1, contractId: C1, announcedStartDate: newStart, announcedLastDay: null, nextCheckOn: null }],
      deletes: [],
    });
  });

  it("usunięcie umowy wycofuje ogłoszony start i koniec (starting przed ending) oraz usuwa wiersz", () => {
    const plan = planEmploymentAnnouncements({
      contracts: [],
      announcements: [
        row({
          id: R1,
          contractId: C1,
          announcedStartDate: "2026-12-15",
          announcedLastDay: "2027-01-10",
        }),
      ],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [
        { kind: "starting", employmentId: R1, startDate: "2026-12-15", cancelled: true },
        { kind: "ending", employmentId: R1, lastDay: "2027-01-10", cancelled: true },
      ],
      inserts: [],
      updates: [],
      deletes: [R1],
    });
  });

  it("umowa terminowa kończąca się za 90 dni nie ogłasza ending i ustawia nextCheckOn na 30 dni przed końcem", () => {
    const start = addCalendarDays(TODAY, -100);
    const end = addCalendarDays(TODAY, 90);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, start, end)],
      announcements: [],
      today: TODAY,
      generateId: idSequence(R1),
    });

    expect(plan).toEqual({
      events: [],
      inserts: [
        {
          id: R1,
          contractId: C1,
          announcedStartDate: null,
          announcedLastDay: null,
          nextCheckOn: addCalendarDays(end, -END_LEAD_DAYS),
        },
      ],
      updates: [],
      deletes: [],
    });
  });

  it("umowa terminowa kończąca się w ciągu 30 dni (także w granicy) ogłasza ending i czyści nextCheckOn", () => {
    const end = addCalendarDays(TODAY, END_LEAD_DAYS);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, "2026-01-01", end)],
      announcements: [row({ id: R1, contractId: C1, nextCheckOn: TODAY })],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [{ kind: "ending", employmentId: R1, lastDay: end, cancelled: false }],
      inserts: [],
      updates: [{ id: R1, contractId: C1, announcedStartDate: null, announcedLastDay: end, nextCheckOn: null }],
      deletes: [],
    });
  });

  it("przedłużenie po weekendzie wycofuje ogłoszone ending bez nowego starting i zachowuje identyfikator", () => {
    const oldEnd = addCalendarDays(TODAY, 10);
    const renewalStart = addCalendarDays(oldEnd, 3); // np. po weekendzie
    const newEnd = addCalendarDays(TODAY, 180);

    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, "2026-01-01", oldEnd), contract(C2, renewalStart, newEnd)],
      announcements: [row({ id: R1, contractId: C1, announcedStartDate: "2026-01-01", announcedLastDay: oldEnd })],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [{ kind: "ending", employmentId: R1, lastDay: oldEnd, cancelled: true }],
      inserts: [],
      updates: [
        {
          id: R1,
          contractId: C1,
          announcedStartDate: "2026-01-01",
          announcedLastDay: null,
          nextCheckOn: addCalendarDays(newEnd, -END_LEAD_DAYS),
        },
      ],
      deletes: [],
    });
  });

  it("powrót po 3 miesiącach tworzy nowe zatrudnienie z nowym identyfikatorem i nie zmienia poprzedniego", () => {
    const firstStart = "2026-01-01";
    const firstEnd = "2026-06-30";
    const returnStart = "2026-10-01";
    const today = "2026-09-25";

    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, firstStart, firstEnd), contract(C2, returnStart, null)],
      announcements: [row({ id: R1, contractId: C1, announcedStartDate: firstStart, announcedLastDay: firstEnd })],
      today,
      generateId: idSequence(R2),
    });

    expect(plan).toEqual({
      events: [{ kind: "starting", employmentId: R2, startDate: returnStart, cancelled: false }],
      inserts: [{ id: R2, contractId: C2, announcedStartDate: returnStart, announcedLastDay: null, nextCheckOn: null }],
      updates: [],
      deletes: [],
    });
  });

  it("stara umowa wpisana później (ponad 14 dni temu) niczego nie ogłasza i nie zakłada wiersza", () => {
    const start = addCalendarDays(TODAY, -(START_BACKFILL_DAYS + 1));
    const end = addCalendarDays(TODAY, -(END_BACKFILL_DAYS + 1));

    expect(
      planEmploymentAnnouncements({
        contracts: [contract(C1, start, null)],
        announcements: [],
        today: TODAY,
        generateId: idSequence(R1),
      }),
    ).toEqual({ events: [], inserts: [], updates: [], deletes: [] });

    expect(
      planEmploymentAnnouncements({
        contracts: [contract(C1, "2025-01-01", end)],
        announcements: [],
        today: TODAY,
        generateId: idSequence(R1),
      }),
    ).toEqual({ events: [], inserts: [], updates: [], deletes: [] });
  });

  it("ogłoszony wcześniej start starszy niż 14 dni zostaje ogłoszony bez zmian", () => {
    const oldStart = addCalendarDays(TODAY, -60);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, oldStart, null)],
      announcements: [row({ id: R1, contractId: C1, announcedStartDate: oldStart })],
      today: TODAY,
    });

    expect(plan).toEqual({ events: [], inserts: [], updates: [], deletes: [] });
  });

  it("umowa pomostowa łącząca dwa zatrudnienia zachowuje starszy wiersz, a nowszy wycofuje i usuwa", () => {
    const plan = planEmploymentAnnouncements({
      contracts: [
        contract(C1, "2026-01-01", "2026-03-31"),
        contract(C2, "2026-04-05", "2026-06-20"),
        contract(C3, "2026-06-25", null),
      ],
      announcements: [
        row({
          id: R2,
          contractId: C3,
          announcedStartDate: "2026-06-25",
          createdAt: new Date("2026-06-01T00:00:00.000Z"),
        }),
        row({
          id: R1,
          contractId: C1,
          announcedStartDate: "2026-01-01",
          announcedLastDay: "2026-03-31",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
      ],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [
        { kind: "starting", employmentId: R2, startDate: "2026-06-25", cancelled: true },
        { kind: "ending", employmentId: R1, lastDay: "2026-03-31", cancelled: true },
      ],
      inserts: [],
      updates: [
        { id: R1, contractId: C1, announcedStartDate: "2026-01-01", announcedLastDay: null, nextCheckOn: null },
      ],
      deletes: [R2],
    });
  });

  it("ostatnia umowa bez daty końca wycofuje ogłoszone ending i czyści nextCheckOn", () => {
    const oldEnd = addCalendarDays(TODAY, 15);
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C1, "2026-01-01", oldEnd), contract(C2, addCalendarDays(oldEnd, 1), null)],
      announcements: [row({ id: R1, contractId: C1, announcedStartDate: "2026-01-01", announcedLastDay: oldEnd })],
      today: TODAY,
    });

    expect(plan).toEqual({
      events: [{ kind: "ending", employmentId: R1, lastDay: oldEnd, cancelled: true }],
      inserts: [],
      updates: [
        { id: R1, contractId: C1, announcedStartDate: "2026-01-01", announcedLastDay: null, nextCheckOn: null },
      ],
      deletes: [],
    });
  });

  it("naprawia wiersz po usunięciu pierwszej umowy z serii, przenosząc go na kolejną bez wycofywania", () => {
    const today = "2026-06-10";
    const plan = planEmploymentAnnouncements({
      contracts: [contract(C2, "2026-04-01", "2026-06-30")],
      announcements: [
        row({
          id: R1,
          contractId: C1,
          announcedStartDate: "2026-01-01",
          announcedLastDay: "2026-06-30",
        }),
      ],
      today,
    });

    expect(plan).toEqual({
      events: [{ kind: "starting", employmentId: R1, startDate: "2026-04-01", cancelled: false }],
      inserts: [],
      updates: [
        {
          id: R1,
          contractId: C2,
          announcedStartDate: "2026-04-01",
          announcedLastDay: "2026-06-30",
          nextCheckOn: null,
        },
      ],
      deletes: [],
    });
  });

  it("nie przenosi osieroconego wiersza przy niejednoznacznym dopasowaniu — wycofuje go", () => {
    const plan = planEmploymentAnnouncements({
      // Dwa osobne okresy zatrudnienia: pierwszy pasuje datą startu, drugi datą końca
      contracts: [contract(C2, "2026-01-01", "2026-03-31"), contract(C3, "2026-05-01", "2026-06-30")],
      announcements: [
        row({ id: R1, contractId: C1, announcedStartDate: "2026-01-01", announcedLastDay: "2026-06-30" }),
      ],
      today: "2026-06-15",
      generateId: idSequence(R2, "019a0000-0000-7000-8000-000000000303"),
    });

    expect(plan.events).toContainEqual({
      kind: "starting",
      employmentId: R1,
      startDate: "2026-01-01",
      cancelled: true,
    });
    expect(plan.events).toContainEqual({
      kind: "ending",
      employmentId: R1,
      lastDay: "2026-06-30",
      cancelled: true,
    });
    expect(plan.deletes).toEqual([R1]);
  });

  it("usuwa pusty wiersz bez ogłoszonych dat i bez nextCheckOn oraz zachowuje kolejność starting przed ending", () => {
    // Pusty wiersz z backfillu, gdy umowa stała się bezterminowa
    expect(
      planEmploymentAnnouncements({
        contracts: [contract(C1, "2025-01-01", null)],
        announcements: [row({ id: R1, contractId: C1, nextCheckOn: TODAY })],
        today: TODAY,
      }),
    ).toEqual({ events: [], inserts: [], updates: [], deletes: [R1] });

    // Krótka nowa umowa: start dziś, koniec za 20 dni -> starting przed ending
    const end = addCalendarDays(TODAY, 20);
    const shortPlan = planEmploymentAnnouncements({
      contracts: [contract(C1, TODAY, end)],
      announcements: [],
      today: TODAY,
      generateId: idSequence(R1),
    });
    expect(shortPlan.events).toEqual([
      { kind: "starting", employmentId: R1, startDate: TODAY, cancelled: false },
      { kind: "ending", employmentId: R1, lastDay: end, cancelled: false },
    ]);
  });

  it("tworzy koperty zgodne z hirahrEvents i zasadą minimum danych", () => {
    const starting = hirahrEmploymentStarting.create({
      source: "hirahr",
      organizationId: ORG_ID,
      resourceType: "employment",
      resourceId: R1,
      resourceVersion: 1,
      data: { employeeId: EMP_ID, startDate: "2027-01-05", cancelled: false },
    });
    const ending = hirahrEmploymentEnding.create({
      source: "hirahr",
      organizationId: ORG_ID,
      resourceType: "employment",
      resourceId: R1,
      resourceVersion: 2,
      data: { employeeId: EMP_ID, lastDay: "2027-06-30", cancelled: true },
    });

    expect(hirahrEvents.parse(starting)).toMatchObject({
      status: "known",
      event: { type: "hirahr.employment.starting", resourceType: "employment", resourceId: R1, resourceVersion: 1 },
    });
    expect(hirahrEvents.parse(ending)).toMatchObject({
      status: "known",
      event: { type: "hirahr.employment.ending", resourceType: "employment", resourceId: R1, resourceVersion: 2 },
    });
    expect(Object.keys(toOutboxRecord(starting).payload).sort()).toEqual(["cancelled", "employeeId", "startDate"]);
    expect(Object.keys(toOutboxRecord(ending).payload).sort()).toEqual(["cancelled", "employeeId", "lastDay"]);
  });

  it("nie uruchamia pętli sprawdzania przy interwale 0", () => {
    const stop = startEmploymentAnnouncementsPolling(0);
    expect(typeof stop).toBe("function");
    stop();
  });
});
