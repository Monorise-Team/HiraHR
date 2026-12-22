"use client";

import type { HiraHRClient, PersonListItem, Unit } from "@hirahr/client";
import {
  Avatar,
  Badge,
  Banner,
  Button,
  Card,
  EmptyState,
  ListItem,
  Select,
  Skeleton,
  TextField,
} from "@monorise-team/ui";
import { UserPlus, Users } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { formatApiError } from "../api-errors";
import { personHash } from "../app-views";
import { CONTRACT_TYPE_LABELS, formatDate, PERSON_STATUS_LABELS } from "../people-ui";

const PAGE_SIZE = 50;

/** Formularz zatrudnienia nowej osoby (K-06): osoba trafia do MonoriseCore bez konta; zaproszenie wysyła Portal. */
function HireForm({ client, onHired }: { client: HiraHRClient; onHired: (employeeId: string) => void }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    setSaving(true);
    setError(null);
    try {
      const hired = await client.people.hire({
        firstName: text("firstName"),
        lastName: text("lastName"),
        ...(text("jobTitle") ? { jobTitle: text("jobTitle") } : {}),
        ...(text("workEmail") ? { workEmail: text("workEmail") } : {}),
      });
      setOpen(false);
      onHired(hired.employeeId);
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się dodać osoby."));
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <div>
        <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
          <UserPlus aria-hidden className="size-4" />
          Dodaj pracownika
        </Button>
      </div>
    );
  }

  return (
    <Card surface="middle" className="flex flex-col gap-3 p-4">
      <p className="text-sm text-text-secondary">
        Nowa osoba trafi do katalogu firmy w Monorise. Konto i zaproszenie wyśle Owner w Portalu.
      </p>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => void submit(event)}>
        <TextField name="firstName" label="Imię" required maxLength={80} autoComplete="off" />
        <TextField name="lastName" label="Nazwisko" required maxLength={80} autoComplete="off" />
        <TextField name="jobTitle" label="Stanowisko (opcjonalnie)" maxLength={120} autoComplete="off" />
        <TextField
          name="workEmail"
          type="email"
          label="Służbowy e-mail (opcjonalnie)"
          maxLength={254}
          autoComplete="off"
        />
        {error ? (
          <div className="sm:col-span-2">
            <Banner tone="danger" message={error} />
          </div>
        ) : null}
        <div className="flex gap-2 sm:col-span-2">
          <Button type="submit" disabled={saving}>
            {saving ? "Zapisywanie…" : "Dodaj"}
          </Button>
          <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={saving}>
            Anuluj
          </Button>
        </div>
      </form>
    </Card>
  );
}

/**
 * Lista ludzi w zasięgu uprawnień `hirahr.employees.read` (wyszukiwanie, filtr jednostki, kolejne strony). Filtr
 * „Pokaż” pojawia się dopiero, gdy firma ma akta osób z usuniętymi danymi (K-26).
 */
export function PeopleView({
  client,
  units,
  canHire = false,
}: {
  client: HiraHRClient;
  units: readonly Unit[];
  canHire?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [unitId, setUnitId] = useState("");
  const [hasRemoved, setHasRemoved] = useState(false);
  const [removed, setRemoved] = useState(false);
  const [result, setResult] = useState<{
    key: string;
    items: PersonListItem[];
    nextCursor: string | null;
    error: string | null;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  const unitNames = useMemo(() => new Map(units.map((unit) => [unit.id, unit.name])), [units]);
  const requestKey = JSON.stringify([query, unitId, removed]);
  // Ładowanie trwa, dopóki wynik nie dotyczy bieżących filtrów (bez ustawiania stanu w efekcie)
  const loading = result?.key !== requestKey;
  const items = loading ? [] : result.items;
  const nextCursor = loading ? null : result.nextCursor;
  const error = (loading ? null : result.error) ?? moreError;

  // Wyszukiwanie po krótkiej przerwie w pisaniu
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    client.people.list({ removed: "true", limit: 1 }).then(
      (page) => {
        if (!cancelled) setHasRemoved(page.items.length > 0);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    const key = JSON.stringify([query, unitId, removed]);
    client.people
      .list({
        search: query || undefined,
        unitId: unitId || undefined,
        removed: removed ? "true" : undefined,
        limit: PAGE_SIZE,
      })
      .then(
        (page) => {
          if (!cancelled) setResult({ key, items: page.items, nextCursor: page.nextCursor, error: null });
        },
        (failure: unknown) => {
          if (!cancelled) {
            setResult({
              key,
              items: [],
              nextCursor: null,
              error: formatApiError(failure, "Nie udało się wczytać listy ludzi."),
            });
          }
        },
      );
    return () => {
      cancelled = true;
    };
  }, [client, query, unitId, removed]);

  const loadMore = useCallback(async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const page = await client.people.list({
        search: query || undefined,
        unitId: unitId || undefined,
        removed: removed ? "true" : undefined,
        limit: PAGE_SIZE,
        cursor: nextCursor,
      });
      setResult((current) =>
        current ? { ...current, items: [...current.items, ...page.items], nextCursor: page.nextCursor } : current,
      );
      setMoreError(null);
    } catch (failure) {
      setMoreError(formatApiError(failure, "Nie udało się wczytać kolejnych osób."));
    } finally {
      setLoadingMore(false);
    }
  }, [client, nextCursor, query, unitId, removed]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className="text-xl font-semibold text-text-primary">Ludzie</h1>
        <p className="text-sm text-text-secondary">Kartoteki osób, do których masz dostęp.</p>
      </div>

      {canHire ? (
        <HireForm
          client={client}
          onHired={(employeeId) => {
            window.location.hash = personHash(employeeId);
          }}
        />
      ) : null}

      <div className={hasRemoved ? "grid gap-3 sm:grid-cols-[1fr_14rem_14rem]" : "grid gap-3 sm:grid-cols-[1fr_16rem]"}>
        <TextField
          label="Szukaj"
          placeholder="Imię lub nazwisko"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          data-shortcut-search
        />
        <Select label="Jednostka" value={unitId} onChange={(event) => setUnitId(event.target.value)}>
          <option value="">Wszystkie</option>
          {units.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.name}
            </option>
          ))}
        </Select>
        {hasRemoved ? (
          <Select
            label="Pokaż"
            value={removed ? "removed" : "current"}
            onChange={(event) => setRemoved(event.target.value === "removed")}
          >
            <option value="current">Bieżące osoby</option>
            <option value="removed">Osoby z usuniętymi danymi</option>
          </Select>
        ) : null}
      </div>

      {error ? <Banner tone="danger" message={error} /> : null}

      <Card surface="middle" className="flex flex-col gap-1 p-2">
        {loading ? (
          <div className="flex flex-col gap-2 p-2" aria-busy="true" aria-label="Wczytywanie listy ludzi">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Users aria-hidden />}
            title={query || unitId ? "Nikt nie pasuje do filtrów" : "Brak osób"}
            description={
              query || unitId ? "Zmień wyszukiwanie albo jednostkę." : "W Twoim zasięgu nie ma jeszcze żadnej osoby."
            }
          />
        ) : (
          <ul className="flex flex-col gap-1" aria-label="Lista ludzi">
            {items.map((person) => {
              const unitLabel = person.unitIds
                .map((id) => unitNames.get(id))
                .filter(Boolean)
                .join(", ");
              const contract = person.currentContractType ? CONTRACT_TYPE_LABELS[person.currentContractType] : null;
              return (
                <li key={person.employeeId}>
                  <ListItem
                    leading={<Avatar name={person.fullName} size="sm" />}
                    title={person.fullName}
                    subtitle={
                      person.removal
                        ? `Akta zostają do ${formatDate(person.removal.retainedUntil)}`
                        : [person.currentPosition?.name, unitLabel].filter(Boolean).join(" · ") || "Bez stanowiska"
                    }
                    meta={
                      person.status !== "ACTIVE" ? (
                        <Badge tone="neutral">{PERSON_STATUS_LABELS[person.status] ?? person.status}</Badge>
                      ) : contract ? (
                        <span className="text-xs text-text-tertiary">{contract}</span>
                      ) : null
                    }
                    onClick={() => {
                      window.location.hash = personHash(person.employeeId);
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {nextCursor && !loading ? (
        <div className="flex justify-center">
          <Button variant="secondary" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
            {loadingMore ? "Wczytywanie…" : "Wczytaj więcej"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
