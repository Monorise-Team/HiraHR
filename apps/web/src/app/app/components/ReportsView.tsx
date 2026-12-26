"use client";

import type { HiraHRClient, Unit, WorkforceReport, WorkforceReportMonth } from "@hirahr/client";
import { BarList, Banner, Button, EmptyState, Select, Skeleton, StatTile, type BarListItem } from "@monorise-team/ui";
import { BarChart3, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { formatApiError } from "../api-errors";
import { reportsHash } from "../app-views";
import { LEAVE_TYPE_LABELS, formatDays } from "../leave-ui";
import { CONTRACT_TYPE_LABELS, formatDate } from "../people-ui";
import {
  currentYearInPoland,
  formatAverageHeadcount,
  formatMonthName,
  formatTurnoverPercent,
  formatWithoutContractBanner,
  reportUnitName,
  shareWidth,
} from "../reports-ui";
import { Section } from "./PersonView";
import { NumberHeader } from "./TimesheetsSection";

const MIN_REPORT_YEAR = 2000;

type Loaded = { key: string; value: WorkforceReport } | { key: string; error: string };

/**
 * Widok „Raporty”: roczne zestawienie stanu zatrudnienia, przyjęć, odejść, rotacji, rodzajów umów,
 * jednostek i nieobecności w zasięgu uprawnień zalogowanej osoby.
 */
export function ReportsView({
  client,
  year: requestedYear,
  units,
}: {
  client: HiraHRClient;
  year: number | null;
  units: readonly Unit[];
}) {
  const currentYear = currentYearInPoland();
  const year = requestedYear ?? currentYear;
  const [unitId, setUnitId] = useState("");
  const [state, setState] = useState<Loaded | null>(null);

  const requestKey = `${year}#${unitId}`;
  const unitNames = useMemo(() => new Map(units.map((unit) => [unit.id, unit.name])), [units]);

  useEffect(() => {
    let cancelled = false;
    client.reports.workforce({ year, ...(unitId ? { unitId } : {}) }).then(
      (value) => {
        if (!cancelled) setState({ key: requestKey, value });
      },
      (failure: unknown) => {
        if (!cancelled) {
          setState({ key: requestKey, error: formatApiError(failure, "Nie udało się wczytać raportu.") });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, year, unitId, requestKey]);

  const current = state?.key === requestKey ? state : null;
  const report = current && "value" in current ? current.value : null;
  const error = current && "error" in current ? current.error : null;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold text-text-primary">Raporty</h1>
          <p className="text-sm text-text-secondary">
            Zatrudnienie, przyjęcia, odejścia, rotacja i nieobecności w wybranym roku.
          </p>
        </div>
        <YearSwitcher year={year} currentYear={currentYear} />
      </div>

      <div className="w-full sm:w-72">
        <Select label="Jednostka" value={unitId} onChange={(event) => setUnitId(event.target.value)}>
          <option value="">Wszystkie</option>
          {units.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.name}
            </option>
          ))}
        </Select>
      </div>

      {error ? <Banner tone="danger" message={error} /> : null}
      {!current ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Wczytywanie raportu">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
          <Skeleton className="h-56" />
          <div className="grid gap-4 lg:grid-cols-2">
            <Skeleton className="h-40" />
            <Skeleton className="h-40" />
          </div>
        </div>
      ) : null}
      {report ? <ReportContent report={report} unitNames={unitNames} /> : null}
    </div>
  );
}

/** Przejście między latami w układzie `MonthSwitcher` z widoku czasu pracy; rok jest w adresie. */
function YearSwitcher({ year, currentYear }: { year: number; currentYear: number }) {
  const open = (target: number) => {
    window.location.hash = reportsHash(target);
  };
  return (
    <div className="flex items-center gap-1">
      <Button
        variant="ghost"
        size="xs"
        icon={<ChevronLeft aria-hidden />}
        aria-label="Poprzedni rok"
        disabled={year <= MIN_REPORT_YEAR}
        onClick={() => open(year - 1)}
      />
      <span className="min-w-20 text-center text-sm font-medium text-text-primary tabular-nums" aria-live="polite">
        {year}
      </span>
      <Button
        variant="ghost"
        size="xs"
        icon={<ChevronRight aria-hidden />}
        aria-label="Następny rok"
        disabled={year >= currentYear}
        onClick={() => open(year + 1)}
      />
    </div>
  );
}

function ReportContent({ report, unitNames }: { report: WorkforceReport; unitNames: ReadonlyMap<string, string> }) {
  const isEmpty =
    report.totals.averageHeadcount === 0 &&
    report.totals.started === 0 &&
    report.totals.ended === 0 &&
    (report.totals.absenceDays === null || report.totals.absenceDays === 0);

  const headcountAtAsOf = report.months[report.months.length - 1]?.headcount ?? 0;

  return (
    <div className="flex flex-col gap-5">
      {report.withoutContract > 0 ? (
        <Banner tone="neutral" message={formatWithoutContractBanner(report.withoutContract)} />
      ) : null}

      {isEmpty ? (
        <Section title={`Rok ${report.year}`}>
          <EmptyState
            icon={<BarChart3 aria-hidden />}
            title="Brak danych za ten rok"
            description="W wybranym roku i jednostce nikt nie był zatrudniony na podstawie umowy w HiraHR."
          />
        </Section>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="Zatrudnieni" value={headcountAtAsOf} hint={`Stan na ${formatDate(report.asOf)}`} />
            <StatTile label="Przyjęcia" value={report.totals.started} />
            <StatTile label="Odejścia" value={report.totals.ended} />
            <StatTile
              label="Rotacja"
              value={formatTurnoverPercent(report.totals.turnoverPercent)}
              hint="Odejścia w tym roku w stosunku do średniego stanu zatrudnienia."
            />
          </div>

          <HeadcountSection report={report} />

          <div className="grid gap-5 lg:grid-cols-2">
            <ContractTypesSection report={report} />
            <UnitsSection report={report} unitNames={unitNames} />
          </div>

          {report.totals.absenceDays !== null ? <AbsencesSection report={report} /> : null}
        </>
      )}
    </div>
  );
}

function HeadcountSection({ report }: { report: WorkforceReport }) {
  const maxHeadcount = Math.max(1, ...report.months.map((row) => row.headcount));
  return (
    <Section
      title="Stan zatrudnienia"
      description={`Średni stan zatrudnienia: ${formatAverageHeadcount(report.totals.averageHeadcount)}.`}
    >
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Stan zatrudnienia, przyjęcia i odejścia w roku {report.year}</caption>
          <thead>
            <tr className="text-xs text-text-tertiary">
              <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                Miesiąc
              </th>
              <th scope="col" className="w-full min-w-28 px-2 py-1.5 text-left font-medium">
                Zatrudnieni
              </th>
              <NumberHeader>Stan</NumberHeader>
              <NumberHeader>Przyjęcia</NumberHeader>
              <NumberHeader>Odejścia</NumberHeader>
            </tr>
          </thead>
          <tbody>
            {report.months.map((row) => (
              <HeadcountRow key={row.month} row={row} maxHeadcount={maxHeadcount} />
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function HeadcountRow({ row, maxHeadcount }: { row: WorkforceReportMonth; maxHeadcount: number }) {
  const width = shareWidth(row.headcount, maxHeadcount);
  return (
    <tr className="border-t border-border-primary">
      <th
        scope="row"
        className="py-2 pr-3 text-left font-normal whitespace-nowrap text-text-primary first-letter:uppercase"
      >
        {formatMonthName(row.month)}
      </th>
      <td className="px-2 py-2">
        <div
          className="flex h-2 w-full overflow-hidden rounded-full bg-progress-track"
          role="img"
          aria-label={`${formatMonthName(row.month)}: ${row.headcount} zatrudnionych`}
        >
          <div className="h-full rounded-full bg-accent" style={{ width: `${width}%` }} />
        </div>
      </td>
      <td className="px-2 py-2 text-right whitespace-nowrap text-text-primary tabular-nums">{row.headcount}</td>
      <td
        className={`px-2 py-2 text-right whitespace-nowrap tabular-nums ${
          row.started > 0 ? "text-text-primary" : "text-text-tertiary"
        }`}
      >
        {row.started}
      </td>
      <td
        className={`px-2 py-2 text-right whitespace-nowrap tabular-nums ${
          row.ended > 0 ? "text-text-primary" : "text-text-tertiary"
        }`}
      >
        {row.ended}
      </td>
    </tr>
  );
}

function ContractTypesSection({ report }: { report: WorkforceReport }) {
  const items: BarListItem[] = report.byContractType.map((row) => ({
    key: row.type,
    label: CONTRACT_TYPE_LABELS[row.type],
    value: row.count,
  }));
  return (
    <Section title="Rodzaje umów" description={`Stan na ${formatDate(report.asOf)}.`}>
      <BarList items={items} labels={{ empty: "Brak zatrudnionych na ten dzień." }} />
    </Section>
  );
}

function UnitsSection({ report, unitNames }: { report: WorkforceReport; unitNames: ReadonlyMap<string, string> }) {
  const items: BarListItem[] = report.byUnit.map((row) => ({
    key: row.unitId ?? "none",
    label: reportUnitName(row.unitId, unitNames),
    value: row.count,
  }));
  return (
    <Section title="Jednostki" description={`Stan na ${formatDate(report.asOf)}.`}>
      <BarList items={items} labels={{ empty: "Brak zatrudnionych na ten dzień." }} />
      <p className="text-xs text-text-tertiary">
        Jednostki są dzisiejsze, a osoba w dwóch jednostkach liczy się w obu.
      </p>
    </Section>
  );
}

function AbsencesSection({ report }: { report: WorkforceReport }) {
  const maxDays = Math.max(1, ...report.months.map((row) => row.absenceDays ?? 0));
  const byType = report.totals.absenceDaysByType;
  const typeItems: BarListItem[] = byType
    ? byType.map((row) => ({
        key: row.type,
        label: LEAVE_TYPE_LABELS[row.type],
        value: row.days,
      }))
    : [];

  return (
    <Section title="Nieobecności" description={`Łącznie w roku: ${formatDays(report.totals.absenceDays ?? 0)}.`}>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <caption className="sr-only">Dni nieobecności w poszczególnych miesiącach roku {report.year}</caption>
          <thead>
            <tr className="text-xs text-text-tertiary">
              <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                Miesiąc
              </th>
              <th scope="col" className="w-full min-w-28 px-2 py-1.5 text-left font-medium">
                Rozkład
              </th>
              <NumberHeader>Dni</NumberHeader>
            </tr>
          </thead>
          <tbody>
            {report.months.map((row) => {
              const days = row.absenceDays ?? 0;
              const width = shareWidth(days, maxDays);
              return (
                <tr key={row.month} className="border-t border-border-primary">
                  <th
                    scope="row"
                    className="py-2 pr-3 text-left font-normal whitespace-nowrap text-text-primary first-letter:uppercase"
                  >
                    {formatMonthName(row.month)}
                  </th>
                  <td className="px-2 py-2">
                    <div
                      className="flex h-2 w-full overflow-hidden rounded-full bg-progress-track"
                      role="img"
                      aria-label={`${formatMonthName(row.month)}: ${formatDays(days)}`}
                    >
                      <div className="h-full rounded-full bg-accent" style={{ width: `${width}%` }} />
                    </div>
                  </td>
                  <td
                    className={`px-2 py-2 text-right whitespace-nowrap tabular-nums ${
                      days > 0 ? "text-text-primary" : "text-text-tertiary"
                    }`}
                  >
                    {formatDays(days)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {byType !== null ? (
        <div className="flex flex-col gap-2 border-t border-border-primary pt-4">
          <h3 className="text-sm font-semibold text-text-primary">Według rodzaju</h3>
          <BarList
            items={typeItems}
            formatValue={(value) => formatDays(value)}
            labels={{ empty: "Brak nieobecności w tym roku." }}
          />
        </div>
      ) : null}
    </Section>
  );
}
