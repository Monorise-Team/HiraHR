import "server-only";
import type { PermissionSnapshot } from "@monorise-team/permissions";
import { CoreApiError, type CoreClient } from "@monorise-team/sdk";
import { HIRAHR_PERMISSIONS, type LeaveType } from "@hirahr/contracts";
import { formatLeavePeriod, formatWorkingDays, LEAVE_TYPE_LABELS } from "@/lib/leave-format";
import { config } from "./config";
import { getMachineCoreClient } from "./core";
import type { OrganizationDirectory } from "./core-directory";
import { CoreMachineTokenError } from "./core-machine";
import { leaveAccessFor } from "./leave-access";
import { getPermissionSnapshotForAccount } from "./permissions";

/** Kategoria powiadomień e-mail MonoriseCore dla wniosków i nieobecności w HiraHR (ADR-0048, ADR-0104). */
export const HIRAHR_LEAVE_NOTIFICATION_CATEGORY = "hirahr.leave" as const;

/** Krótki limit czasu dla best-effort zlecenia powiadomienia do MonoriseCore (ms). */
export const DEFAULT_NOTIFICATION_TIMEOUT_MS = 3_000;

export type LeaveNotificationEvent = "requested" | "decided" | "entered" | "cancelled";

export interface LeaveNotificationMessage {
  readonly title: string;
  readonly body: string;
}

export interface LeaveNotificationRequest {
  readonly id: string;
  readonly employeeId: string;
  readonly type: LeaveType;
  readonly startDate: string;
  readonly endDate: string;
  readonly workingDays: number;
  readonly note?: string | null;
  readonly decisionNote?: string | null;
}

export interface LeaveNotificationOptions {
  core?: Pick<CoreClient, "sendNotification">;
  appUrl?: string;
  timeoutMs?: number;
  warn?: (message: string) => void;
  getPermissionSnapshot?: (target: { organizationId: string; accountId: string }) => Promise<PermissionSnapshot>;
}

export type LeaveNotificationIdempotencyKeyInput =
  | {
      readonly event: "requested" | "entered" | "cancelled";
      readonly requestId: string;
      readonly recipientAccountId: string;
    }
  | {
      readonly event: "decided";
      readonly requestId: string;
      readonly recipientAccountId: string;
      readonly decision: "APPROVED" | "REJECTED";
    };

function approverLeaveTypeLabel(type: LeaveType): string {
  return type === "SICK" ? "Nieobecność" : LEAVE_TYPE_LABELS[type];
}

/**
 * Buduje adres widoku urlopów na originie aplikacji HiraHR (`HIRAHR_APP_URL`), np.
 * `http://hirahr.localhost:3600/#urlopy`. Zwraca `null`, gdy adres bazowy jest niepoprawny.
 */
export function buildLeaveActionUrl(appUrl: string): string | null {
  try {
    const parsed = new URL(appUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.origin}/#urlopy`;
  } catch {
    return null;
  }
}

/**
 * Deterministyczny klucz idempotencji (`Idempotency-Key`, 1–255 drukowalnych znaków ASCII)
 * dla powiadomień o wnioskach urlopowych, dzięki czemu ponowienia żądania nie wyślą duplikatu.
 */
export function buildLeaveNotificationIdempotencyKey(params: LeaveNotificationIdempotencyKeyInput): string {
  const base = `hirahr:leave:${params.event}:${params.requestId}:${params.recipientAccountId}`;
  return params.event === "decided" ? `${base}:${params.decision}` : base;
}

/**
 * Treść e-maila do lidera jednostki o nowym wniosku urlopowym.
 * Dla zwolnienia lekarskiego rodzaj jest maskowany jako „Nieobecność”, a uwagi są pomijane.
 */
export function buildLeaveRequestedMessage(input: {
  employeeName: string;
  type: LeaveType;
  startDate: string;
  endDate: string;
  workingDays: number;
  note?: string | null;
}): LeaveNotificationMessage {
  const name = input.employeeName.trim();
  const typeLabel = approverLeaveTypeLabel(input.type);
  const period = formatLeavePeriod(input.startDate, input.endDate);
  const days = formatWorkingDays(input.workingDays);
  const note = input.type === "SICK" ? "" : (input.note?.trim() ?? "");

  const title = `Wniosek urlopowy do akceptacji: ${name}`;
  const mainSentence = `${name} składa wniosek: ${typeLabel}, ${period} (${days}).`;
  const body = note ? `${mainSentence} Uwagi: „${note}”.` : mainSentence;
  return { title, body };
}

/**
 * Treść e-maila do osoby o decyzji w sprawie jej wniosku (akceptacja albo odrzucenie).
 * Gdy imię i nazwisko rozpatrującego nie jest znane, zdanie z osobą jest pomijane.
 */
export function buildLeaveDecidedMessage(input: {
  type: LeaveType;
  startDate: string;
  endDate: string;
  workingDays: number;
  decision: "APPROVED" | "REJECTED";
  deciderName?: string | null;
  decisionNote?: string | null;
}): LeaveNotificationMessage {
  const typeLabel = LEAVE_TYPE_LABELS[input.type];
  const period = formatLeavePeriod(input.startDate, input.endDate);
  const days = formatWorkingDays(input.workingDays);
  const decider = input.deciderName?.trim() ?? "";
  const decisionNote = input.decisionNote?.trim() ?? "";

  const title = input.decision === "APPROVED" ? "Urlop zaakceptowany" : "Wniosek urlopowy odrzucony";
  const parts = [`${typeLabel}, ${period} (${days}).`];
  if (decider) parts.push(`Decyzja: ${decider}.`);
  if (decisionNote) parts.push(`Uzasadnienie: „${decisionNote}”.`);

  return { title, body: parts.join(" ") };
}

/**
 * Treść e-maila do osoby, której kadry wpisały zaakceptowaną nieobecność (w tym zwolnienie lekarskie).
 * Gdy imię i nazwisko osoby wpisującej nie jest znane, zdanie z osobą jest pomijane.
 */
export function buildLeaveEnteredMessage(input: {
  type: LeaveType;
  startDate: string;
  endDate: string;
  workingDays: number;
  actorName?: string | null;
}): LeaveNotificationMessage {
  const typeLabel = LEAVE_TYPE_LABELS[input.type];
  const period = formatLeavePeriod(input.startDate, input.endDate);
  const days = formatWorkingDays(input.workingDays);
  const actor = input.actorName?.trim() ?? "";

  const title = "Kadry wpisały Twoją nieobecność";
  const parts = [`${typeLabel}, ${period} (${days}).`];
  if (actor) parts.push(`Wpis: ${actor}.`);

  return { title, body: parts.join(" ") };
}

/**
 * Treść e-maila do osoby, której wniosek albo wpis został wycofany przez kogoś innego (np. kadry).
 * Gdy imię i nazwisko osoby wycofującej nie jest znane, zdanie z osobą jest pomijane.
 */
export function buildLeaveCancelledByOtherMessage(input: {
  type: LeaveType;
  startDate: string;
  endDate: string;
  actorName?: string | null;
}): LeaveNotificationMessage {
  const typeLabel = LEAVE_TYPE_LABELS[input.type];
  const period = formatLeavePeriod(input.startDate, input.endDate);
  const actor = input.actorName?.trim() ?? "";

  const title = "Wycofano Twoją nieobecność";
  const parts = [`${typeLabel}, ${period}.`];
  if (actor) parts.push(`Wycofanie: ${actor}.`);

  return { title, body: parts.join(" ") };
}

/**
 * Treść e-maila do lidera jednostki, gdy osoba sama wycofała swój zaakceptowany urlop.
 * Zwolnienie lekarskie jest maskowane jako „Nieobecność”.
 */
export function buildLeaveCancelledForApproverMessage(input: {
  employeeName: string;
  type: LeaveType;
  startDate: string;
  endDate: string;
  workingDays: number;
}): LeaveNotificationMessage {
  const name = input.employeeName.trim();
  const typeLabel = approverLeaveTypeLabel(input.type);
  const period = formatLeavePeriod(input.startDate, input.endDate);
  const days = formatWorkingDays(input.workingDays);

  return {
    title: `Urlop wycofany: ${name}`,
    body: `Zaakceptowany urlop został wycofany: ${typeLabel}, ${period} (${days}).`,
  };
}

function describeNotificationError(error: unknown): string {
  if (error instanceof CoreApiError) {
    return `CoreApiError (HTTP ${error.status}, ${error.code}, requestId=${error.requestId})`;
  }
  if (error instanceof CoreMachineTokenError) {
    const parts = [error.status !== undefined ? `HTTP ${error.status}` : null, error.code ?? null].filter(Boolean);
    return parts.length > 0 ? `CoreMachineTokenError (${parts.join(", ")})` : "CoreMachineTokenError";
  }
  if (error instanceof Error) {
    return error.name;
  }
  return "UnknownError";
}

/**
 * Wyznacza identyfikatory kont aktywnych liderów jednostek pracownika, którzy według swojej
 * migawki uprawnień mogą rozpatrzyć jego wniosek (`canDecide`), z pominięciem samej osoby i duplikatów.
 * Błąd pobrania migawki jednego lidera nie przerywa sprawdzania pozostałych.
 */
export async function resolveLeaveApproverAccountIds(
  params: {
    organizationId: string;
    personEmployeeId: string;
    directory: OrganizationDirectory;
  },
  options: Pick<LeaveNotificationOptions, "warn" | "getPermissionSnapshot"> = {},
): Promise<string[]> {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const getSnapshot = options.getPermissionSnapshot ?? getPermissionSnapshotForAccount;
  const personUnitIds = params.directory.unitsByEmployee.get(params.personEmployeeId) ?? [];
  if (personUnitIds.length === 0) return [];

  const candidateIds = new Set<string>();
  for (const unitId of personUnitIds) {
    for (const leaderEmployeeId of params.directory.leadersByUnit.get(unitId) ?? []) {
      if (leaderEmployeeId !== params.personEmployeeId) {
        candidateIds.add(leaderEmployeeId);
      }
    }
  }
  if (candidateIds.size === 0) return [];

  const resolved = await Promise.all(
    [...candidateIds].map(async (leaderEmployeeId): Promise<string | null> => {
      const leader = params.directory.people.get(leaderEmployeeId);
      if (!leader || leader.status !== "ACTIVE" || !leader.accountId) {
        return null;
      }
      try {
        const snapshot = await getSnapshot({
          organizationId: params.organizationId,
          accountId: leader.accountId,
        });
        // Bez włączonego HiraHR lider nie otworzy wniosku, więc nie wysyłamy mu e-maila
        if (!snapshot.products.includes(HIRAHR_PERMISSIONS.product)) return null;
        const access = leaveAccessFor(
          { employeeId: leaderEmployeeId },
          snapshot,
          params.personEmployeeId,
          personUnitIds,
        );
        return access.canDecide ? leader.accountId : null;
      } catch (error) {
        warn(
          `[hirahr.notifications] Nie udało się sprawdzić uprawnień adresata powiadomienia (${describeNotificationError(error)}).`,
        );
        return null;
      }
    }),
  );

  const accountIds = new Set<string>();
  for (const accountId of resolved) {
    if (accountId) accountIds.add(accountId);
  }
  return [...accountIds];
}

async function deliverLeaveNotification(
  params: {
    organizationId: string;
    recipientAccountId: string;
    event: LeaveNotificationEvent;
    requestId: string;
    idempotencyKey: string;
    message: LeaveNotificationMessage;
  },
  options: Pick<LeaveNotificationOptions, "core" | "appUrl" | "timeoutMs" | "warn"> = {},
): Promise<void> {
  const core = options.core ?? getMachineCoreClient();
  const appUrl = options.appUrl ?? config.appUrl;
  const timeoutMs = options.timeoutMs ?? DEFAULT_NOTIFICATION_TIMEOUT_MS;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const actionUrl = buildLeaveActionUrl(appUrl);

  try {
    await core.sendNotification({
      path: { organizationId: params.organizationId },
      body: {
        recipientAccountId: params.recipientAccountId,
        category: HIRAHR_LEAVE_NOTIFICATION_CATEGORY,
        title: params.message.title,
        body: params.message.body,
        ...(actionUrl ? { actionUrl } : {}),
      },
      headers: { "Idempotency-Key": params.idempotencyKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    warn(
      `[hirahr.notifications] Nie udało się wysłać powiadomienia (${params.event}, wniosek ${params.requestId}, ${describeNotificationError(error)}).`,
    );
  }
}

/**
 * Wysyła powiadomienia e-mail do uprawnionych liderów jednostek po złożeniu własnego wniosku (`PENDING`).
 * Działa w trybie best-effort po zatwierdzeniu transakcji i nigdy nie rzuca wyjątku.
 */
export async function notifyLeaveRequested(
  params: {
    organizationId: string;
    request: LeaveNotificationRequest;
    directory: OrganizationDirectory;
  },
  options: LeaveNotificationOptions = {},
): Promise<void> {
  const person = params.directory.people.get(params.request.employeeId);
  if (!person) return;

  const approverAccountIds = await resolveLeaveApproverAccountIds(
    {
      organizationId: params.organizationId,
      personEmployeeId: params.request.employeeId,
      directory: params.directory,
    },
    options,
  );
  if (approverAccountIds.length === 0) return;

  const message = buildLeaveRequestedMessage({
    employeeName: person.fullName,
    type: params.request.type,
    startDate: params.request.startDate,
    endDate: params.request.endDate,
    workingDays: params.request.workingDays,
    note: params.request.note,
  });

  await Promise.all(
    approverAccountIds.map((recipientAccountId) =>
      deliverLeaveNotification(
        {
          organizationId: params.organizationId,
          recipientAccountId,
          event: "requested",
          requestId: params.request.id,
          idempotencyKey: buildLeaveNotificationIdempotencyKey({
            event: "requested",
            requestId: params.request.id,
            recipientAccountId,
          }),
          message,
        },
        options,
      ),
    ),
  );
}

/**
 * Wysyła powiadomienie e-mail do składającego po zaakceptowaniu albo odrzuceniu jego wniosku.
 * Pomija wysyłkę, gdy adresatem byłaby ta sama osoba co rozpatrujący albo gdy osoba nie ma konta.
 */
export async function notifyLeaveDecided(
  params: {
    organizationId: string;
    request: LeaveNotificationRequest;
    decision: "APPROVED" | "REJECTED";
    deciderAccountId: string;
    directory: OrganizationDirectory;
  },
  options: LeaveNotificationOptions = {},
): Promise<void> {
  const person = params.directory.people.get(params.request.employeeId);
  if (!person?.accountId || person.accountId === params.deciderAccountId) return;

  const deciderName = params.directory.peopleByAccount.get(params.deciderAccountId)?.fullName ?? null;
  const message = buildLeaveDecidedMessage({
    type: params.request.type,
    startDate: params.request.startDate,
    endDate: params.request.endDate,
    workingDays: params.request.workingDays,
    decision: params.decision,
    deciderName,
    decisionNote: params.request.decisionNote,
  });

  await deliverLeaveNotification(
    {
      organizationId: params.organizationId,
      recipientAccountId: person.accountId,
      event: "decided",
      requestId: params.request.id,
      idempotencyKey: buildLeaveNotificationIdempotencyKey({
        event: "decided",
        requestId: params.request.id,
        recipientAccountId: person.accountId,
        decision: params.decision,
      }),
      message,
    },
    options,
  );
}

/**
 * Wysyła powiadomienie e-mail do osoby, której kadry wpisały zaakceptowaną nieobecność.
 * Pomija wysyłkę przy wpisie dla samego siebie albo gdy osoba nie ma konta.
 */
export async function notifyLeaveEntered(
  params: {
    organizationId: string;
    request: LeaveNotificationRequest;
    actorAccountId: string;
    directory: OrganizationDirectory;
  },
  options: LeaveNotificationOptions = {},
): Promise<void> {
  const person = params.directory.people.get(params.request.employeeId);
  if (!person?.accountId || person.accountId === params.actorAccountId) return;

  const actorName = params.directory.peopleByAccount.get(params.actorAccountId)?.fullName ?? null;
  const message = buildLeaveEnteredMessage({
    type: params.request.type,
    startDate: params.request.startDate,
    endDate: params.request.endDate,
    workingDays: params.request.workingDays,
    actorName,
  });

  await deliverLeaveNotification(
    {
      organizationId: params.organizationId,
      recipientAccountId: person.accountId,
      event: "entered",
      requestId: params.request.id,
      idempotencyKey: buildLeaveNotificationIdempotencyKey({
        event: "entered",
        requestId: params.request.id,
        recipientAccountId: person.accountId,
      }),
      message,
    },
    options,
  );
}

/**
 * Wysyła powiadomienia e-mail po wycofaniu wniosku albo wpisu nieobecności:
 * - wycofanie przez inną osobę → do pracownika,
 * - wycofanie własnego zaakceptowanego wniosku → do uprawnionych liderów jednostek,
 * - wycofanie własnego oczekującego wniosku → bez e-maila.
 */
export async function notifyLeaveCancelled(
  params: {
    organizationId: string;
    request: LeaveNotificationRequest;
    previousStatus: "PENDING" | "APPROVED";
    actorAccountId: string;
    cancelledBySelf: boolean;
    directory: OrganizationDirectory;
  },
  options: LeaveNotificationOptions = {},
): Promise<void> {
  const person = params.directory.people.get(params.request.employeeId);
  if (!person) return;

  if (!params.cancelledBySelf) {
    if (!person.accountId || person.accountId === params.actorAccountId) return;
    const actorName = params.directory.peopleByAccount.get(params.actorAccountId)?.fullName ?? null;
    const message = buildLeaveCancelledByOtherMessage({
      type: params.request.type,
      startDate: params.request.startDate,
      endDate: params.request.endDate,
      actorName,
    });
    await deliverLeaveNotification(
      {
        organizationId: params.organizationId,
        recipientAccountId: person.accountId,
        event: "cancelled",
        requestId: params.request.id,
        idempotencyKey: buildLeaveNotificationIdempotencyKey({
          event: "cancelled",
          requestId: params.request.id,
          recipientAccountId: person.accountId,
        }),
        message,
      },
      options,
    );
    return;
  }

  if (params.previousStatus !== "APPROVED") return;

  const approverAccountIds = await resolveLeaveApproverAccountIds(
    {
      organizationId: params.organizationId,
      personEmployeeId: params.request.employeeId,
      directory: params.directory,
    },
    options,
  );
  if (approverAccountIds.length === 0) return;

  const message = buildLeaveCancelledForApproverMessage({
    employeeName: person.fullName,
    type: params.request.type,
    startDate: params.request.startDate,
    endDate: params.request.endDate,
    workingDays: params.request.workingDays,
  });

  await Promise.all(
    approverAccountIds.map((recipientAccountId) =>
      deliverLeaveNotification(
        {
          organizationId: params.organizationId,
          recipientAccountId,
          event: "cancelled",
          requestId: params.request.id,
          idempotencyKey: buildLeaveNotificationIdempotencyKey({
            event: "cancelled",
            requestId: params.request.id,
            recipientAccountId,
          }),
          message,
        },
        options,
      ),
    ),
  );
}
