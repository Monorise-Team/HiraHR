"use client";

import type { CompanyTimesheetMonth, HiraHRClient, TimesheetPerson } from "@hirahr/client";
import { Badge, Banner, Button, EmptyState, Skeleton, useToast } from "@monorise-team/ui";
import { ChevronLeft, ChevronRight, Clock, Download } from "lucide-react";
import { useEffect, useState } from "react";
import { formatApiError } from "../api-errors";
import { personHash, timesheetsHash } from "../app-views";
import { formatDays } from "../leave-ui";
import { formatMonthKey, formatWaitingPeople, lastEndedMonth, shiftMonthKey } from "../timesheet-ui";
import { Section } from "./PersonView";
import { MinutesCell, NumberHeader } from "./TimesheetsSection";

const WAITING_PREVIEW = 10;

type Loaded = { month: string; value: CompanyTimesheetMonth } | { month: string; error: string };

/** Zestawienie miesiąca firmy dla płac: kto czeka na zatwierdzenie w TimoTime, sumy i pliki CSV. */
export function TimesheetsView({
  client,
  month: requestedMonth,
  canOpenPeople,
}: {
  client: HiraHRClient;
  month: string | null;
  canOpenPeople: boolean;
}) {
  const month = requestedMonth ?? lastEndedMonth();
  const [state, setState] = useState<Loaded | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.timesheets.company(month).then(
      (value) => {
        if (!cancelled) setState({ month, value });
      },
      (failure: unknown) => {
        if (!cancelled) {
          setState({ month, error: formatApiError(failure, "Nie udało się wczytać zestawienia czasu pracy.") });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, month]);

  const current = state?.month === month ? state : null;
  const summary = current && "value" in current ? current.value : null;
  const error = current && "error" in current ? current.error : null;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold text-text-primary">Czas pracy</h1>
          <p className="text-sm text-text-secondary">Miesiące zatwierdzone w TimoTime, gotowe dla płac.</p>
        </div>
        <MonthSwitcher month={month} hashFor={timesheetsHash} />
      </div>

      {error ? <Banner tone="danger" message={error} /> : null}
      {!current ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Wczytywanie zestawienia czasu pracy">
          <Skeleton className="h-28" />
          <Skeleton className="h-48" />
        </div>
      ) : null}
      {summary ? (
        <>
          {summary.waiting.length > 0 ? (
            <WaitingSection key={month} waiting={summary.waiting} canOpenPeople={canOpenPeople} />
          ) : null}
          <ApprovedSection client={client} summary={summary} canOpenPeople={canOpenPeople} />
        </>
      ) : null}
    </div>
  );
}

/** Przejście między zakończonymi miesiącami; miesiąc jest w adresie ekranu. */
export function MonthSwitcher({ month, hashFor }: { month: string; hashFor: (month: string) => string }) {
  const open = (target: string) => {
    window.location.hash = hashFor(target);
  };
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="xs"
        icon={<ChevronLeft aria-hidden />}
        aria-label="Poprzedni miesiąc"
        onClick={() => open(shiftMonthKey(month, -1))}
      />
      <span
        className="min-w-36 text-center text-sm font-medium text-text-primary first-letter:uppercase"
        aria-live="polite"
      >
        {formatMonthKey(month)}
      </span>
      <Button
        variant="ghost"
        size="xs"
        icon={<ChevronRight aria-hidden />}
        aria-label="Następny miesiąc"
        disabled={month >= lastEndedMonth()}
        onClick={() => open(shiftMonthKey(month, 1))}
      />
    </div>
  );
}

export function PersonName({ person, linked }: { person: TimesheetPerson; linked: boolean }) {
  const name = `${person.lastName} ${person.firstName}`.trim();
  return linked ? (
    <a href={personHash(person.employeeId)} className="hover:underline">
      {name}
    </a>
  ) : (
    name
  );
}

function WaitingSection({
  waiting,
  canOpenPeople,
}: {
  waiting: CompanyTimesheetMonth["waiting"];
  canOpenPeople: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? waiting : waiting.slice(0, WAITING_PREVIEW);
  return (
    <Section
      title={`${formatWaitingPeople(waiting.length)} na zatwierdzenie w TimoTime`}
      description="Miesiąc zatwierdza osoba przełożona w TimoTime. W pliku z sumami te osoby są bez liczb."
    >
      <ul className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2" aria-label="Osoby czekające na zatwierdzenie">
        {visible.map(({ person, reason }) => (
          <li key={person.employeeId} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-primary">
            <span className="min-w-0 truncate">
              <PersonName person={person} linked={canOpenPeople} />
            </span>
            {reason === "REOPENED" ? (
              <Badge tone="warning" className="whitespace-nowrap">
                Otwarty ponownie
              </Badge>
            ) : null}
          </li>
        ))}
      </ul>
      {waiting.length > WAITING_PREVIEW ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Pokaż mniej" : `Pokaż wszystkie (${waiting.length})`}
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

function ApprovedSection({
  client,
  summary,
  canOpenPeople,
}: {
  client: HiraHRClient;
  summary: CompanyTimesheetMonth;
  canOpenPeople: boolean;
}) {
  const toast = useToast();
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = summary.approved.length === 0;

  const download = async (rows: "SUMMARY" | "DAYS") => {
    setDownloading(true);
    setError(null);
    try {
      const file = await client.timesheets.downloadCsv(summary.month, rows);
      saveFile(file.blob, file.fileName);
      toast.toast({ tone: "success", title: "Pobrano plik. Pobranie jest w dzienniku firmy." });
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się pobrać pliku."));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Section
      title="Zatwierdzone miesiące"
      description={
        empty ? undefined : "Pobranie pliku zapisuje się w dzienniku firmy, bo to dane o czasie pracy całej firmy."
      }
      action={
        empty ? null : (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              size="sm"
              icon={<Download aria-hidden />}
              disabled={downloading}
              onClick={() => void download("SUMMARY")}
            >
              Pobierz sumy (CSV)
            </Button>
            <Button
              variant="secondary"
              size="sm"
              icon={<Download aria-hidden />}
              disabled={downloading}
              onClick={() => void download("DAYS")}
            >
              Pobierz dni (CSV)
            </Button>
          </div>
        )
      }
    >
      {error ? <Banner tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {empty ? (
        <EmptyState
          icon={<Clock aria-hidden />}
          title="Brak zatwierdzonych miesięcy"
          description="Miesiące pojawiają się tutaj same, gdy osoba przełożona zatwierdzi je w TimoTime."
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">Czas pracy w miesiącu {formatMonthKey(summary.month)}</caption>
            <thead>
              <tr className="text-xs text-text-tertiary">
                <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                  Osoba
                </th>
                <NumberHeader>Praca</NumberHeader>
                <NumberHeader>Norma</NumberHeader>
                <NumberHeader>Nadgodziny</NumberHeader>
                <NumberHeader>W nocy</NumberHeader>
                <NumberHeader>W dni wolne</NumberHeader>
                <NumberHeader>Nieobecność</NumberHeader>
              </tr>
            </thead>
            <tbody>
              {summary.approved.map(({ person, totals }) => (
                <tr key={person.employeeId} className="border-t border-border-primary">
                  <th scope="row" className="max-w-44 truncate py-2 pr-3 text-left font-normal text-text-primary">
                    <PersonName person={person} linked={canOpenPeople} />
                  </th>
                  <MinutesCell value={totals.workMinutes} />
                  <MinutesCell value={totals.normMinutes} />
                  <MinutesCell value={totals.overtimeMinutes} />
                  <MinutesCell value={totals.nightMinutes} />
                  <MinutesCell value={totals.dayOffWorkMinutes} />
                  <td
                    className={`px-2 py-2 text-right whitespace-nowrap tabular-nums ${
                      totals.absentDays > 0 ? "text-text-primary" : "text-text-tertiary"
                    }`}
                  >
                    {formatDays(totals.absentDays)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

/** Zapisuje pobraną treść jako plik; adres `blob:` zwalniamy po przekazaniu go przeglądarce. */
function saveFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
