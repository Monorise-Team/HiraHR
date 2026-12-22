"use client";

import {
  ApiError,
  DEFAULT_VISIBLE_TO_EMPLOYEE,
  DOCUMENT_CATEGORIES,
  type DocumentCategory,
  type DocumentsSummary,
  type DocumentStorageUsage,
  type EmployeeDocument,
  type HiraHRClient,
  type PersonCard,
} from "@hirahr/client";
import {
  Badge,
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  ProgressBar,
  Select,
  Skeleton,
  TextArea,
  TextField,
  useToast,
} from "@monorise-team/ui";
import { Download, ExternalLink, FileText, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { formatApiError } from "../api-errors";
import {
  DOCUMENT_CATEGORY_LABELS,
  DOCUMENT_FILE_ACCEPT,
  formatFileSize,
  formatRetention,
  formatStorageBanner,
  formatStorageUsageText,
  groupDocumentsByCategory,
  isInlineDocumentType,
  suggestTitleFromFileName,
} from "../documents-ui";
import { formatDate, formatDateTime } from "../people-ui";
import { Section } from "./PersonView";

type State =
  | { status: "loading"; key: string }
  | { status: "hidden"; key: string }
  | { status: "error"; key: string; message: string }
  | {
      status: "ready";
      key: string;
      summary: DocumentsSummary;
      documents: EmployeeDocument[];
      nextCursor: string | null;
      storageUsage: DocumentStorageUsage | null;
    };

/**
 * Akta osobowe (części A–E) i dokumenty dodatkowe na karcie osoby oraz w „Mój profil”.
 * Sekcja znika, gdy zalogowana osoba nie ma wglądu w dokumenty tej osoby (serwer odpowiada 403/404).
 */
export function DocumentsSection({
  client,
  card,
  isOwnProfile,
}: {
  client: HiraHRClient;
  card: PersonCard;
  isOwnProfile: boolean;
}) {
  const toast = useToast();
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<State | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [editing, setEditing] = useState<EmployeeDocument | null>(null);
  const [toDelete, setToDelete] = useState<EmployeeDocument | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const contractsSignature = card.contracts
    .map((contract) => `${contract.id}:${contract.type}:${contract.endDate ?? ""}`)
    .join(",");
  const key = `${card.employeeId}|${contractsSignature}|${version}`;

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      client.documents.summary(card.employeeId),
      client.documents.list(card.employeeId, { limit: 100 }),
    ]).then(
      async ([summary, page]) => {
        if (cancelled) return;
        let storageUsage: DocumentStorageUsage | null = null;
        if (summary.access.canManage) {
          storageUsage = await client.documents.storageUsage().catch(() => null);
        }
        if (cancelled) return;
        setState({
          status: "ready",
          key,
          summary,
          documents: page.items,
          nextCursor: page.nextCursor,
          storageUsage,
        });
      },
      (failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404)) {
          setState({ status: "hidden", key });
        } else {
          setState({ status: "error", key, message: formatApiError(failure, "Nie udało się wczytać dokumentów.") });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, card.employeeId, key]);

  const current: State = state && state.key === key ? state : { status: "loading", key };
  if (current.status === "hidden") return null;

  const refresh = () => setVersion((value) => value + 1);
  const summary = current.status === "ready" ? current.summary : null;
  const canUpload = summary?.access.canUpload ?? false;
  // Zakres liczy serwer dla tej konkretnej osoby (globalne możliwości konta mogą dotyczyć innej jednostki)
  const hasFullRead = summary?.access.canRead ?? false;
  const title = isOwnProfile && !hasFullRead ? "Moje dokumenty" : "Akta osobowe";
  const description =
    isOwnProfile && !hasFullRead
      ? "Dokumenty udostępnione przez kadry."
      : "Części A–E akt osobowych i dokumenty dodatkowe; pliki są szyfrowane i rejestrowane w dzienniku.";

  const loadMore = async () => {
    if (current.status !== "ready" || !current.nextCursor || loadingMore) return;
    setLoadingMore(true);
    setActionError(null);
    try {
      const page = await client.documents.list(card.employeeId, { limit: 100, cursor: current.nextCursor });
      setState((previous) =>
        previous && previous.status === "ready" && previous.key === key
          ? {
              ...previous,
              documents: [...previous.documents, ...page.items],
              nextCursor: page.nextCursor,
            }
          : previous,
      );
    } catch (failure) {
      setActionError(formatApiError(failure, "Nie udało się wczytać kolejnych dokumentów."));
    } finally {
      setLoadingMore(false);
    }
  };

  const remove = async (document: EmployeeDocument) => {
    setActionError(null);
    try {
      await client.documents.delete(document.id);
      toast.toast({ tone: "success", title: "Usunięto dokument." });
      refresh();
    } catch (failure) {
      setActionError(formatApiError(failure, "Nie udało się usunąć dokumentu."));
    }
  };

  const groups = current.status === "ready" ? groupDocumentsByCategory(current.documents) : [];
  const retentionInfo = summary ? formatRetention(summary.retention) : null;
  const storageBanner =
    current.status === "ready" && current.storageUsage ? formatStorageBanner(current.storageUsage) : null;
  const storageFull = current.status === "ready" && current.storageUsage?.state === "FULL";

  return (
    <Section
      title={title}
      description={description}
      action={
        canUpload ? (
          <Button
            variant="secondary"
            size="sm"
            icon={<Plus aria-hidden />}
            onClick={() => setUploadOpen(true)}
            disabled={storageFull}
          >
            Dodaj dokument
          </Button>
        ) : null
      }
    >
      {current.status === "error" ? <Banner tone="danger" message={current.message} /> : null}
      {actionError ? <Banner tone="danger" message={actionError} /> : null}
      {current.status === "loading" ? <Skeleton className="h-24" /> : null}

      {current.status === "ready" ? (
        <div className="flex flex-col gap-4">
          {retentionInfo ? (
            retentionInfo.tone === "warning" ? (
              <Banner tone="warning" message={retentionInfo.text} />
            ) : (
              <p className="text-xs text-text-secondary">{retentionInfo.text}</p>
            )
          ) : null}

          {current.storageUsage ? (
            <div className="flex flex-col gap-2">
              {storageBanner ? <Banner tone={storageBanner.tone} message={storageBanner.message} /> : null}
              <div className="flex flex-col gap-1">
                <span className="text-xs text-text-tertiary">{formatStorageUsageText(current.storageUsage)}</span>
                {current.storageUsage.quotaBytes === null ? null : (
                  <ProgressBar
                    value={Math.min(100, Math.round(current.storageUsage.usedRatio * 100))}
                    label="Zużycie miejsca na pliki firmy"
                  />
                )}
              </div>
            </div>
          ) : null}

          {groups.length === 0 ? (
            <p className="text-sm text-text-secondary">
              {isOwnProfile && !hasFullRead
                ? "Nie masz jeszcze udostępnionych dokumentów."
                : "Brak dokumentów w aktach osobowych."}
            </p>
          ) : (
            <div className="flex flex-col gap-5">
              {groups.map((group) => (
                <div key={group.category} className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-medium text-text-primary">{group.label}</h3>
                    <Badge tone="neutral">{current.summary.counts[group.category]}</Badge>
                  </div>
                  <ul className="flex flex-col divide-y divide-border-primary rounded-lg border border-border-primary px-3">
                    {group.items.map((document) => {
                      const inline = isInlineDocumentType(document.contentType);
                      const href = client.documents.contentUrl(document.id);
                      return (
                        <li key={document.id} className="flex flex-wrap items-start justify-between gap-3 py-3">
                          {/* Na wąskim ekranie przyciski schodzą pod opis, zamiast ściskać tytuł */}
                          <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <FileText className="size-4 shrink-0 text-text-tertiary" aria-hidden />
                              <span className="min-w-0 text-sm font-medium break-words text-text-primary">
                                {document.title}
                              </span>
                              {document.visibleToEmployee && hasFullRead ? (
                                <Badge tone="accent" className="whitespace-nowrap">
                                  Widoczny dla pracownika
                                </Badge>
                              ) : null}
                            </div>
                            <span className="text-xs break-words text-text-secondary">
                              {[
                                document.fileName,
                                formatFileSize(document.sizeBytes),
                                document.documentDate ? `data: ${formatDate(document.documentDate)}` : null,
                                document.uploadedBy ? `dodane przez: ${document.uploadedBy.name}` : null,
                                formatDateTime(document.createdAt),
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                            {document.notes ? (
                              <span className="text-xs whitespace-pre-wrap text-text-tertiary">{document.notes}</span>
                            ) : null}
                          </div>

                          <div className="flex flex-wrap items-center gap-1">
                            <Button
                              asChild
                              variant="ghost"
                              size="xs"
                              icon={inline ? <ExternalLink aria-hidden /> : <Download aria-hidden />}
                            >
                              <a
                                href={href}
                                target={inline ? "_blank" : undefined}
                                rel={inline ? "noopener noreferrer" : undefined}
                                download={inline ? undefined : document.fileName}
                              >
                                {inline ? "Otwórz" : "Pobierz"}
                              </a>
                            </Button>
                            {document.access.canManage ? (
                              <>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  icon={<Pencil aria-hidden />}
                                  aria-label={`Edytuj dokument: ${document.title}`}
                                  onClick={() => setEditing(document)}
                                >
                                  Edytuj
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="xs"
                                  icon={<Trash2 aria-hidden />}
                                  aria-label={`Usuń dokument: ${document.title}`}
                                  onClick={() => setToDelete(document)}
                                >
                                  Usuń
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {current.nextCursor ? (
            <div>
              <Button variant="secondary" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
                {loadingMore ? "Wczytywanie…" : "Wczytaj więcej"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {uploadOpen ? (
        <UploadDocumentDialog
          client={client}
          card={card}
          maxFileBytes={current.status === "ready" ? (current.storageUsage?.maxFileBytes ?? null) : null}
          onClose={() => setUploadOpen(false)}
          onSaved={() => {
            setUploadOpen(false);
            toast.toast({ tone: "success", title: "Dodano dokument." });
            refresh();
          }}
        />
      ) : null}

      {editing ? (
        <EditDocumentDialog
          client={client}
          document={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            toast.toast({ tone: "success", title: "Zapisano zmiany dokumentu." });
            refresh();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null);
        }}
        title="Usunąć dokument?"
        description={
          toDelete
            ? `Dokument „${toDelete.title}” zostanie trwale usunięty z akt osobowych i magazynu plików. Zdarzenie zapisze się w dzienniku.`
            : ""
        }
        confirmLabel="Usuń dokument"
        danger
        onConfirm={() => {
          const target = toDelete;
          setToDelete(null);
          if (target) void remove(target);
        }}
      />
    </Section>
  );
}

function UploadDocumentDialog({
  client,
  card,
  maxFileBytes,
  onClose,
  onSaved,
}: {
  client: HiraHRClient;
  card: PersonCard;
  maxFileBytes: number | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [category, setCategory] = useState<DocumentCategory>("B");
  const [title, setTitle] = useState("");
  const [lastSuggestedTitle, setLastSuggestedTitle] = useState("");
  const [documentDate, setDocumentDate] = useState("");
  const [visibleToEmployee, setVisibleToEmployee] = useState<boolean>(DEFAULT_VISIBLE_TO_EMPLOYEE.B);
  const [visibilityTouched, setVisibilityTouched] = useState(false);
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = event.target.files?.[0] ?? null;
    setFile(picked);
    if (picked) {
      const suggested = suggestTitleFromFileName(picked.name);
      if (!title.trim() || title === lastSuggestedTitle) {
        setTitle(suggested);
        setLastSuggestedTitle(suggested);
      }
    }
  };

  const handleCategoryChange = (nextCategory: DocumentCategory) => {
    setCategory(nextCategory);
    if (!visibilityTouched) {
      setVisibleToEmployee(DEFAULT_VISIBLE_TO_EMPLOYEE[nextCategory]);
    }
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) {
      setError("Wybierz plik do dodania.");
      return;
    }
    if (maxFileBytes !== null && file.size > maxFileBytes) {
      setError(`Plik jest za duży. Największy dozwolony rozmiar to ${formatFileSize(maxFileBytes)}.`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await client.documents.upload(card.employeeId, file, {
        category,
        title: title.trim() || undefined,
        documentDate: documentDate || undefined,
        visibleToEmployee,
        notes: notes.trim() || undefined,
      });
      onSaved();
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się dodać dokumentu."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Dodaj dokument"
      description={card.fullName}
    >
      <form className="flex flex-col gap-3" onSubmit={(event) => void save(event)}>
        {error ? <Banner tone="danger" message={error} /> : null}
        <div className="flex flex-col gap-1">
          <label htmlFor="hirahr-document-file" className="text-sm font-medium text-text-primary">
            Plik
          </label>
          <input
            id="hirahr-document-file"
            type="file"
            accept={DOCUMENT_FILE_ACCEPT}
            required
            onChange={handleFileChange}
            className="block w-full rounded-control border border-border-primary bg-bg-primary px-3 py-2 text-sm text-text-primary file:mr-3 file:rounded-control file:border-0 file:bg-bg-secondary file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-text-primary"
          />
          <span className="text-xs text-text-tertiary">
            {file
              ? `Wybrano: ${file.name} (${formatFileSize(file.size)})`
              : `PDF, PNG, JPEG, GIF, WebP, DOCX, XLSX, ODT, ODS${maxFileBytes ? ` · maks. ${formatFileSize(maxFileBytes)}` : ""}`}
          </span>
        </div>

        <Select
          label="Część akt"
          value={category}
          onChange={(event) => handleCategoryChange(event.target.value as DocumentCategory)}
        >
          {DOCUMENT_CATEGORIES.map((value) => (
            <option key={value} value={value}>
              {DOCUMENT_CATEGORY_LABELS[value]}
            </option>
          ))}
        </Select>

        <TextField
          label="Tytuł dokumentu"
          placeholder="np. Umowa o pracę 2026"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          maxLength={200}
        />

        <TextField
          label="Data dokumentu (opcjonalna)"
          type="date"
          value={documentDate}
          onChange={(event) => setDocumentDate(event.target.value)}
        />

        <Checkbox
          label="Widoczny dla pracownika"
          checked={visibleToEmployee}
          onCheckedChange={(checked) => {
            setVisibilityTouched(true);
            setVisibleToEmployee(checked === true);
          }}
        />

        <TextArea
          label="Uwagi"
          rows={2}
          maxLength={1000}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Anuluj
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving ? "Dodawanie…" : "Dodaj dokument"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function EditDocumentDialog({
  client,
  document,
  onClose,
  onSaved,
}: {
  client: HiraHRClient;
  document: EmployeeDocument;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [category, setCategory] = useState<DocumentCategory>(document.category);
  const [title, setTitle] = useState(document.title);
  const [documentDate, setDocumentDate] = useState(document.documentDate ?? "");
  const [visibleToEmployee, setVisibleToEmployee] = useState(document.visibleToEmployee);
  const [notes, setNotes] = useState(document.notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError("Podaj tytuł dokumentu.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await client.documents.update(document.id, {
        category,
        title: trimmedTitle,
        documentDate: documentDate || null,
        visibleToEmployee,
        notes: notes.trim() || null,
      });
      onSaved();
    } catch (failure) {
      setError(formatApiError(failure, "Nie udało się zapisać zmian dokumentu."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Edytuj dokument"
      description={document.fileName}
    >
      <form className="flex flex-col gap-3" onSubmit={(event) => void save(event)}>
        {error ? <Banner tone="danger" message={error} /> : null}
        <Select
          label="Część akt"
          value={category}
          onChange={(event) => setCategory(event.target.value as DocumentCategory)}
        >
          {DOCUMENT_CATEGORIES.map((value) => (
            <option key={value} value={value}>
              {DOCUMENT_CATEGORY_LABELS[value]}
            </option>
          ))}
        </Select>

        <TextField
          label="Tytuł dokumentu"
          required
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />

        <TextField
          label="Data dokumentu (opcjonalna)"
          type="date"
          value={documentDate}
          onChange={(event) => setDocumentDate(event.target.value)}
        />

        <Checkbox
          label="Widoczny dla pracownika"
          checked={visibleToEmployee}
          onCheckedChange={(checked) => setVisibleToEmployee(checked === true)}
        />

        <TextArea
          label="Uwagi"
          rows={2}
          maxLength={1000}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />

        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Anuluj
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving ? "Zapisywanie…" : "Zapisz"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
