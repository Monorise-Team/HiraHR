"use client";

import { ApiError, type EmployeeTimesheet, type EmployeeTimesheetDetails, type HiraHRClient } from "@hirahr/client";
import { Badge, Banner, Button, Skeleton } from "@monorise-team/ui";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { formatApiError } from "../api-errors";
import { WEEKDAY_SHORT, absenceLabel, formatPolishDayAndMonth, isoWeekday } from "../leave-ui";
import { formatMinutes, formatMonthKey, summarizeTotals } from "../timesheet-ui";
import { Section } from "./PersonView";

const PAGE_SIZE = 6;

/**
 * Miesiące czasu pracy osoby zatwierdzone w TimoTime (K-11). Sekcja znika, gdy nie ma żadnego miesiąca
 * (firma bez TimoTime) albo gdy zalogowana osoba nie ma do nich wglądu.
 */
export function TimesheetsSection({
  client,
  employeeId,
  isOwnProfile,
}: {
  client: HiraHRClient;
  employeeId: string;
  isOwnProfile: boolean;
}) {
  const [items, setItems] = useState<EmployeeTimesheet[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    let cancelled = false;
    client.timesheets.list(employeeId, { limit: PAGE_SIZE }).then(
      (page) => {
        if (cancelled) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
      },
      (failure: unknown) => {
        if (cancelled || (failure instanceof ApiError && (failure.status === 403 || failure.status === 404))) return;
        setError(formatApiError(failure, "Nie udało się wczytać czasu pracy."));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, employeeId]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await client.timesheets.list(employeeId, { limit: PAGE_SIZE, cursor: nextCursor });
      setItems((current) => [...current, ...page.items]);
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się wczytać kolejnych miesięcy."));
    } finally {
      setLoadingMore(false);
    }
  };

  if (items.length === 0 && !error) return null;

  return (
    <Section
      title="Czas pracy"
      description={
        isOwnProfile ? "Twoje miesiące zatwierdzone w TimoTime." : "Miesiące zatwierdzone w TimoTime, od najnowszego."
      }
    >
      {error ? <Banner tone="danger" message={error} /> : null}
      {items.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border-primary" aria-label="Miesiące czasu pracy">
          {items.map((timesheet) => (
            <MonthRow key={timesheet.month} client={client} employeeId={employeeId} timesheet={timesheet} />
          ))}
        </ul>
      ) : null}
      {nextCursor ? (
        <div className="flex justify-center">
          <Button variant="secondary" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? "Wczytywanie…" : "Wczytaj starsze"}
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

function MonthRow({
  client,
  employeeId,
  timesheet,
}: {
  client: HiraHRClient;
  employeeId: string;
  timesheet: EmployeeTimesheet;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const reopened = timesheet.state === "REOPENED";
  return (
    <li className="flex flex-col gap-3 py-2 first:pt-0 last:pb-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-start gap-2 rounded-md px-1 py-1.5 text-left hover:bg-row-hover"
      >
        {open ? (
          <ChevronDown className="mt-0.5 size-4 shrink-0 text-text-tertiary" aria-hidden />
        ) : (
          <ChevronRight className="mt-0.5 size-4 shrink-0 text-text-tertiary" aria-hidden />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-text-primary">
            <span className="first-letter:uppercase">{formatMonthKey(timesheet.month)}</span>
            {reopened ? (
              <Badge tone="warning" className="whitespace-nowrap">
                Otwarty ponownie
              </Badge>
            ) : null}
          </span>
          <span className="text-sm text-text-secondary">
            {reopened
              ? "W TimoTime trwa poprawka. Obowiązujące liczby pojawią się po ponownym zatwierdzeniu."
              : timesheet.totals
                ? summarizeTotals(timesheet.totals)
                : null}
          </span>
        </span>
      </button>
      <div id={panelId} hidden={!open}>
        {open ? <MonthDays client={client} employeeId={employeeId} month={timesheet.month} /> : null}
      </div>
    </li>
  );
}

function MonthDays({ client, employeeId, month }: { client: HiraHRClient; employeeId: string; month: string }) {
  const [details, setDetails] = useState<EmployeeTimesheetDetails | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.timesheets.get(employeeId, month).then(
      (loaded) => {
        if (!cancelled) setDetails(loaded);
      },
      (failure: unknown) => {
        if (!cancelled) setError(formatApiError(failure, "Nie udało się wczytać dni miesiąca."));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, employeeId, month]);

  if (error) return <Banner tone="danger" message={error} />;
  if (!details) return <Skeleton className="h-40" />;
  if (details.days.length === 0) {
    return <p className="px-1 text-sm text-text-secondary">Dni pojawią się po ponownym zatwierdzeniu miesiąca.</p>;
  }

  return (
    <div className="flex flex-col gap-2">
      {details.state === "REOPENED" && details.totals ? (
        <p className="px-1 text-sm text-text-secondary">
          Poprzednie zatwierdzenie, już nie obowiązuje: {summarizeTotals(details.totals)}.
        </p>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Dni miesiąca {formatMonthKey(month)}</caption>
          <thead>
            <tr className="text-xs text-text-tertiary">
              <th scope="col" className="py-1.5 pr-3 pl-1 text-left font-medium">
                Dzień
              </th>
              <NumberHeader>Praca</NumberHeader>
              <NumberHeader>Norma</NumberHeader>
              <NumberHeader>Nadgodziny</NumberHeader>
              <NumberHeader>W nocy</NumberHeader>
              <th scope="col" className="py-1.5 pl-3 text-left font-medium">
                Uwagi
              </th>
            </tr>
          </thead>
          <tbody>
            {details.days.map((day) => (
              <tr key={day.date} className="border-t border-border-primary">
                <th
                  scope="row"
                  className="py-1.5 pr-3 pl-1 text-left font-normal whitespace-nowrap text-text-primary tabular-nums"
                >
                  {formatPolishDayAndMonth(day.date)}{" "}
                  <span className="text-text-tertiary">{WEEKDAY_SHORT[isoWeekday(day.date)]}</span>
                </th>
                <MinutesCell value={day.workMinutes} />
                <MinutesCell value={day.normMinutes} />
                <MinutesCell value={day.overtimeMinutes} />
                <MinutesCell value={day.nightMinutes} />
                <td className="py-1.5 pl-3 text-text-secondary">
                  {day.absent ? absenceLabel(day.absenceType) : day.dayOff ? "Dzień wolny" : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function NumberHeader({ children }: { children: string }) {
  return (
    <th scope="col" className="px-2 py-1.5 text-right font-medium whitespace-nowrap">
      {children}
    </th>
  );
}

/** Komórka z czasem; zero jest przygaszone, żeby wzrok trafiał na dni z pracą. */
export function MinutesCell({ value }: { value: number }) {
  return (
    <td
      className={`px-2 py-1.5 text-right whitespace-nowrap tabular-nums ${value > 0 ? "text-text-primary" : "text-text-tertiary"}`}
    >
      {formatMinutes(value)}
    </td>
  );
}
