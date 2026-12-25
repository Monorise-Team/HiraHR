"use client";

import type { HiraHRClient, LaborCostSettings } from "@hirahr/client";
import { Banner, Button, Card, Skeleton, TextField, useToast } from "@monorise-team/ui";
import { useEffect, useState, type FormEvent } from "react";
import { formatApiError } from "../api-errors";
import { percentFromField, percentToField } from "../labor-cost-ui";

const FIELDS = [
  { key: "employmentPercent", label: "Umowa o pracę (%)" },
  { key: "mandatePercent", label: "Umowa zlecenie (%)" },
  { key: "specificTaskPercent", label: "Umowa o dzieło (%)" },
] as const;

type Draft = Record<(typeof FIELDS)[number]["key"], string>;

const toDraft = (settings: LaborCostSettings): Draft => ({
  employmentPercent: percentToField(settings.employmentPercent),
  mandatePercent: percentToField(settings.mandatePercent),
  specificTaskPercent: percentToField(settings.specificTaskPercent),
});

/**
 * Narzuty pracodawcy do kosztów pracy (K-19). HiraHR nie podpowiada procentu. Zmienia je tylko osoba z podglądem
 * danych wrażliwych, bo z różnicy sum dałoby się wyliczyć cudzą pensję.
 */
export function LaborCostSettingsSection({ client, canEdit }: { client: HiraHRClient; canEdit: boolean }) {
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.laborCosts.settings().then(
      (settings) => {
        if (!cancelled) setDraft(toDraft(settings));
      },
      (failure: unknown) => {
        if (!cancelled) setError(formatApiError(failure, "Nie udało się wczytać narzutów."));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await client.laborCosts.updateSettings({
        employmentPercent: percentFromField(draft.employmentPercent),
        mandatePercent: percentFromField(draft.mandatePercent),
        specificTaskPercent: percentFromField(draft.specificTaskPercent),
      });
      setDraft(toDraft(saved));
      toast.toast({ tone: "success", title: "Zapisano narzuty." });
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się zapisać narzutów."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      {error ? <Banner tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {draft ? (
        <Card surface="middle" className="p-5">
          <form className="flex flex-col gap-4" onSubmit={(event) => void save(event)}>
            <p className="text-sm text-text-secondary">
              Narzut to koszt, który firma płaci ponad wynagrodzenie brutto. Wpisz procent od osoby, która prowadzi
              płace. Puste pole oznacza koszt bez narzutów.
            </p>
            <div className="grid gap-3 sm:grid-cols-3">
              {FIELDS.map(({ key, label }) => (
                <TextField
                  key={key}
                  label={label}
                  inputMode="decimal"
                  autoComplete="off"
                  maxLength={6}
                  value={draft[key]}
                  disabled={!canEdit || saving}
                  onChange={(event) => setDraft({ ...draft, [key]: event.target.value })}
                />
              ))}
            </div>
            {canEdit ? (
              <div className="flex justify-end">
                <Button type="submit" variant="primary" disabled={saving}>
                  {saving ? "Zapisywanie…" : "Zapisz"}
                </Button>
              </div>
            ) : (
              <p className="text-sm text-text-secondary">
                Narzuty zmienia osoba, która widzi dane wrażliwe w całej firmie.
              </p>
            )}
          </form>
        </Card>
      ) : error ? null : (
        <Skeleton className="h-40" aria-label="Wczytywanie narzutów" />
      )}
    </div>
  );
}
