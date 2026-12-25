"use client";

import { ApiError, type HiraHRClient, type LaborCostMonth, type LaborCostPeople } from "@hirahr/client";
import { Badge, Banner, Button, ConfirmDialog, EmptyState, Select, Skeleton, useToast } from "@monorise-team/ui";
import { Coins, Eye, EyeOff, Send } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { formatApiError } from "../api-errors";
import { SETTINGS_HASHES, laborCostsHash } from "../app-views";
import {
  MISSING_REASON_LABELS,
  SURCHARGE_GROUP_LABELS,
  formatMinor,
  formatMissingCount,
  formatPeopleCount,
  formatPublication,
  laborCostProjectName,
  laborCostUnitName,
} from "../labor-cost-ui";
import { CONTRACT_TYPE_LABELS } from "../people-ui";
import { formatMinutes, formatMonthKey, lastEndedMonth } from "../timesheet-ui";
import { Field, Section } from "./PersonView";
import { NumberHeader } from "./TimesheetsSection";
import { MonthSwitcher, PersonName } from "./TimesheetsView";

const LIST_PREVIEW = 10;

type Loaded = { month: string; value: LaborCostMonth } | { month: string; error: string };

/**
 * Koszty pracy miesiąca (K-19, ADR-0128): sumy od trzech osób dokładnie takie, jakie dostanie FynraFinance, lista
 * braków i przekazanie. Kosztu jednej osoby ekran nie pokazuje, dopóki ktoś z podglądem danych wrażliwych o to nie
 * poprosi.
 */
export function LaborCostsView({
  client,
  month: requestedMonth,
  canOpenPeople,
  canReadSensitive,
}: {
  client: HiraHRClient;
  month: string | null;
  canOpenPeople: boolean;
  canReadSensitive: boolean;
}) {
  const month = requestedMonth ?? lastEndedMonth();
  const [state, setState] = useState<Loaded | null>(null);

  const load = useCallback(
    () =>
      client.laborCosts.month(month).then(
        (value): Loaded => ({ month, value }),
        (failure: unknown): Loaded => ({
          month,
          error: formatApiError(failure, "Nie udało się policzyć kosztów pracy."),
        }),
      ),
    [client, month],
  );
  const reload = useCallback(async () => setState(await load()), [load]);

  useEffect(() => {
    let cancelled = false;
    void load().then((loaded) => {
      if (!cancelled) setState(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [load]);

  const current = state?.month === month ? state : null;
  const costs = current && "value" in current ? current.value : null;
  const error = current && "error" in current ? current.error : null;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold text-text-primary">Koszty pracy</h1>
          <p className="text-sm text-text-secondary">
            Szacunkowy koszt pracy z umów i czasu pracy, w sumach od trzech osób.
          </p>
        </div>
        <MonthSwitcher month={month} hashFor={laborCostsHash} />
      </div>

      {error ? <Banner tone="danger" message={error} /> : null}
      {!current ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label="Liczenie kosztów pracy">
          <Skeleton className="h-36" />
          <Skeleton className="h-48" />
        </div>
      ) : null}
      {costs ? (
        <>
          <SummarySection
            key={`summary-${month}`}
            client={client}
            costs={costs}
            canEditSurcharges={canReadSensitive}
            onReload={reload}
          />
          {costs.missing.length > 0 ? (
            <MissingSection key={`missing-${month}`} missing={costs.missing} canOpenPeople={canOpenPeople} />
          ) : null}
          {costs.severalUnits.length > 0 ? (
            <SeveralUnitsSection
              client={client}
              people={costs.severalUnits}
              canEdit={canReadSensitive}
              onReload={reload}
            />
          ) : null}
          {costs.sums ? (
            <>
              <UnitsSection month={month} units={costs.sums.units} />
              <ProjectsSection month={month} projects={costs.sums.projects} />
            </>
          ) : null}
          {canReadSensitive ? (
            // Po każdej zmianie danych koszt osób chowa się i trzeba go odsłonić od nowa
            <PeopleSection
              key={`people-${month}-${costs.sums?.fingerprint ?? "brak"}`}
              client={client}
              month={month}
              canOpenPeople={canOpenPeople}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function SummarySection({
  client,
  costs,
  canEditSurcharges,
  onReload,
}: {
  client: HiraHRClient;
  costs: LaborCostMonth;
  canEditSurcharges: boolean;
  onReload: () => Promise<void>;
}) {
  const toast = useToast();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { sums, publication, withoutSurcharge } = costs;

  if (!sums) {
    return (
      <Section title="Suma miesiąca">
        <EmptyState
          icon={<Coins aria-hidden />}
          title="Za mało osób z kosztem"
          description="Suma dla jednej albo dwóch osób zdradzałaby czyjąś pensję, więc HiraHR jej nie pokazuje i nie przekazuje."
        />
      </Section>
    );
  }

  const publish = async () => {
    setSending(true);
    setError(null);
    try {
      await client.laborCosts.publish(costs.month, sums.fingerprint);
      toast.toast({ tone: "success", title: "Przekazano do FynraFinance. Wpis jest w dzienniku firmy." });
      await onReload();
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się przekazać kosztów pracy."));
      // Ktoś zmienił dane po otwarciu ekranu: pokazujemy nowe sumy, a decyzja należy do osoby
      if (failure instanceof ApiError && failure.status === 409) await onReload();
    } finally {
      setSending(false);
    }
  };

  const missing = formatMissingCount(costs.missing.length);
  const upToDate = publication !== null && !publication.changed;
  return (
    <Section
      title="Suma miesiąca"
      action={
        <Button
          variant={upToDate ? "secondary" : "primary"}
          size="sm"
          icon={<Send aria-hidden />}
          disabled={sending}
          onClick={() => setConfirming(true)}
        >
          {sending ? "Przekazywanie…" : upToDate ? "Przekaż jeszcze raz" : "Przekaż do FynraFinance"}
        </Button>
      }
    >
      {error ? <Banner tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {publication?.changed ? (
        <Banner
          tone="warning"
          role="status"
          title="Dane zmieniły się od przekazania"
          message="FynraFinance dalej pokazuje poprzednie sumy. Przekaż miesiąc jeszcze raz, żeby je zastąpić."
        />
      ) : null}
      <dl className="grid gap-4 sm:grid-cols-3">
        <Field label="Szacunkowy koszt pracy">
          <span className="text-lg font-semibold tabular-nums">{formatMinor(sums.amountMinor)}</span>
        </Field>
        <Field label="Osoby z kosztem">
          {formatPeopleCount(sums.employeeCount)}
          {missing ? <span className="block text-text-secondary">{missing}</span> : null}
        </Field>
        <Field label="FynraFinance">
          {publication ? (
            <>
              Przekazane
              <span className="block text-text-secondary">{formatPublication(publication)}</span>
            </>
          ) : (
            "Jeszcze nieprzekazane"
          )}
        </Field>
      </dl>
      {withoutSurcharge.length > 0 ? (
        <p className="text-sm text-text-secondary">
          <Badge tone="neutral" className="mr-1.5 whitespace-nowrap">
            Bez narzutów pracodawcy
          </Badge>
          Dotyczy: {withoutSurcharge.map((group) => SURCHARGE_GROUP_LABELS[group]).join(", ")}.{" "}
          {canEditSurcharges ? (
            <a href={SETTINGS_HASHES["labor-costs"]} className="text-text-primary underline underline-offset-2">
              Wpisz narzuty
            </a>
          ) : null}
        </p>
      ) : null}
      <p className="text-xs text-text-tertiary">
        FynraFinance dostaje miesiąc tylko wtedy, gdy firma ma ją włączoną. Po późniejszym włączeniu przekaż miesiąc
        jeszcze raz.
      </p>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Przekazać koszty pracy za ${formatMonthKey(costs.month)}?`}
        description={`Do FynraFinance trafią sumy na jednostki i projekty: ${formatMinor(sums.amountMinor)}, ${formatPeopleCount(sums.employeeCount)}.${missing ? ` ${missing}.` : ""} Nazwisk i pensji tam nie będzie. Przekazanie zapisuje się w dzienniku firmy.`}
        confirmLabel="Przekaż"
        onConfirm={() => {
          setConfirming(false);
          void publish();
        }}
      />
    </Section>
  );
}

function MissingSection({ missing, canOpenPeople }: { missing: LaborCostMonth["missing"]; canOpenPeople: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? missing : missing.slice(0, LIST_PREVIEW);
  return (
    <Section
      title={`Brakuje danych: ${formatPeopleCount(missing.length)}`}
      description="Kosztu tych osób nie ma w sumach. Miesiąc można przekazać mimo braków, a po uzupełnieniu przekazać jeszcze raz."
    >
      <ul className="flex flex-col divide-y divide-border-primary" aria-label="Osoby, którym brakuje danych">
        {visible.map(({ person, reason }) => (
          <li
            key={person.employeeId}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm"
          >
            <span className="min-w-0 truncate text-text-primary">
              <PersonName person={person} linked={canOpenPeople} />
            </span>
            <span className="text-text-secondary">{MISSING_REASON_LABELS[reason]}</span>
          </li>
        ))}
      </ul>
      {missing.length > LIST_PREVIEW ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Pokaż mniej" : `Pokaż wszystkie (${missing.length})`}
          </Button>
        </div>
      ) : null}
    </Section>
  );
}

function SeveralUnitsSection({
  client,
  people,
  canEdit,
  onReload,
}: {
  client: HiraHRClient;
  people: LaborCostMonth["severalUnits"];
  canEdit: boolean;
  onReload: () => Promise<void>;
}) {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const change = async (employeeId: string, unitId: string | null) => {
    setSavingId(employeeId);
    setError(null);
    try {
      await client.laborCosts.setCostUnit(employeeId, unitId);
      await onReload();
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się zapisać jednostki kosztów."));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <Section
      title="Osoby w kilku jednostkach"
      description={
        canEdit
          ? "Wybierz jednostkę, do której trafia koszt osoby. Bez wyboru jest przy całej firmie."
          : "Bez wybranej jednostki koszt osoby jest przy całej firmie. Wybiera ją osoba, która widzi dane wrażliwe."
      }
    >
      {error ? <Banner tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      <div className="grid gap-3 sm:grid-cols-2">
        {people.map(({ person, units, costUnitId }) => (
          <Select
            key={person.employeeId}
            label={`${person.lastName} ${person.firstName}`.trim()}
            value={costUnitId ?? ""}
            disabled={!canEdit || savingId !== null}
            onChange={(event) => void change(person.employeeId, event.target.value || null)}
          >
            <option value="">Cała firma (bez wyboru)</option>
            {units.map((unit) => (
              <option key={unit.id} value={unit.id}>
                {unit.name}
              </option>
            ))}
          </Select>
        ))}
      </div>
    </Section>
  );
}

type Sums = NonNullable<LaborCostMonth["sums"]>;

/** Komórka z kwotą albo liczbą osób. */
function NumberCell({ children }: { children: ReactNode }) {
  return <td className="px-2 py-2 text-right whitespace-nowrap text-text-primary tabular-nums">{children}</td>;
}

function CostTable({ caption, first, children }: { caption: string; first: ReactNode; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="text-xs text-text-tertiary">{first}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function FirstHeader({ children }: { children: string }) {
  return (
    <th scope="col" className="py-1.5 pr-3 text-left font-medium">
      {children}
    </th>
  );
}

function UnitsSection({ month, units }: { month: string; units: Sums["units"] }) {
  return (
    <Section title="Jednostki" description="Kwota jednostki obejmuje też zespoły pod nią.">
      <CostTable
        caption={`Koszty pracy jednostek, ${formatMonthKey(month)}`}
        first={
          <>
            <FirstHeader>Jednostka</FirstHeader>
            <NumberHeader>Osoby</NumberHeader>
            <NumberHeader>Koszt</NumberHeader>
          </>
        }
      >
        {units.map((unit) => (
          <tr key={unit.unitId ?? "firma"} className="border-t border-border-primary">
            <th
              scope="row"
              className="py-2 pr-3 text-left font-normal text-text-primary"
              style={{ paddingInlineStart: `${unit.depth * 1.25}rem` }}
            >
              {laborCostUnitName(unit)}
              {unit.includesSmaller ? (
                <span className="block text-xs text-text-tertiary">w tym mniejsze zespoły</span>
              ) : null}
            </th>
            <NumberCell>{unit.employeeCount}</NumberCell>
            <NumberCell>{formatMinor(unit.totalMinor)}</NumberCell>
          </tr>
        ))}
      </CostTable>
    </Section>
  );
}

function ProjectsSection({ month, projects }: { month: string; projects: Sums["projects"] }) {
  return (
    <Section
      title="Projekty"
      description="Koszt dzieli się według czasu na zadaniach w KivoTasks. Projekt z jedną albo dwiema osobami trafia do pozycji zbiorczej."
    >
      <CostTable
        caption={`Koszty pracy projektów, ${formatMonthKey(month)}`}
        first={
          <>
            <FirstHeader>Projekt</FirstHeader>
            <NumberHeader>Osoby</NumberHeader>
            <NumberHeader>Czas</NumberHeader>
            <NumberHeader>Koszt</NumberHeader>
          </>
        }
      >
        {projects.map((project) => (
          <tr key={project.projectId ?? project.kind} className="border-t border-border-primary">
            <th scope="row" className="py-2 pr-3 text-left font-normal text-text-primary">
              {laborCostProjectName(project)}
              {project.kind === "OUTSIDE_PROJECTS" && project.includesSmaller ? (
                <span className="block text-xs text-text-tertiary">w tym małe projekty</span>
              ) : null}
            </th>
            <NumberCell>{project.employeeCount}</NumberCell>
            <NumberCell>{formatMinutes(project.minutes)}</NumberCell>
            <NumberCell>{formatMinor(project.amountMinor)}</NumberCell>
          </tr>
        ))}
      </CostTable>
    </Section>
  );
}

/** Koszt pojedynczych osób: dane wrażliwe, odsłaniane na żądanie jak wynagrodzenia w kartotece. */
function PeopleSection({
  client,
  month,
  canOpenPeople,
}: {
  client: HiraHRClient;
  month: string;
  canOpenPeople: boolean;
}) {
  const [data, setData] = useState<LaborCostPeople | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reveal = async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await client.laborCosts.people(month));
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się odczytać kosztu osób."));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Section
      title="Koszt pojedynczych osób"
      description="To dane o wynagrodzeniach. Zostają w HiraHR, a każde wyświetlenie trafia do dziennika dostępu tych osób."
      action={
        data ? (
          <Button variant="secondary" size="sm" icon={<EyeOff aria-hidden />} onClick={() => setData(null)}>
            Ukryj
          </Button>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            icon={<Eye aria-hidden />}
            disabled={loading}
            onClick={() => void reveal()}
          >
            {loading ? "Odczytywanie…" : "Pokaż"}
          </Button>
        )
      }
    >
      {error ? <Banner tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {data && data.people.length === 0 ? (
        <p className="text-sm text-text-secondary">Nikt nie ma kosztu w tym miesiącu.</p>
      ) : null}
      {data && data.people.length > 0 ? (
        <CostTable
          caption={`Koszt pracy osób, ${formatMonthKey(month)}`}
          first={
            <>
              <FirstHeader>Osoba</FirstHeader>
              <NumberHeader>Czas</NumberHeader>
              <NumberHeader>W tym narzuty</NumberHeader>
              <NumberHeader>Koszt</NumberHeader>
            </>
          }
        >
          {data.people.map((row) => (
            <tr key={row.person.employeeId} className="border-t border-border-primary align-top">
              <th scope="row" className="py-2 pr-3 text-left font-normal text-text-primary">
                <PersonName person={row.person} linked={canOpenPeople} />
                <span className="block text-xs text-text-tertiary">
                  {[row.unit?.name, ...row.contractTypes.map((type) => CONTRACT_TYPE_LABELS[type])]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                {row.projects.map((project) => (
                  <span key={project.projectId} className="block text-xs text-text-secondary">
                    {project.name ?? "Nieznany projekt"}: {formatMinutes(project.minutes)},{" "}
                    {formatMinor(project.amountMinor)}
                  </span>
                ))}
              </th>
              <NumberCell>{formatMinutes(row.minutes)}</NumberCell>
              <NumberCell>{formatMinor(row.surchargeMinor)}</NumberCell>
              <NumberCell>{formatMinor(row.amountMinor)}</NumberCell>
            </tr>
          ))}
        </CostTable>
      ) : null}
    </Section>
  );
}
