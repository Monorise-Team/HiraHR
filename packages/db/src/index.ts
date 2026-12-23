import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "./generated/prisma/client.js";

export { Prisma, PrismaClient } from "./generated/prisma/client.js";
export type * from "./generated/prisma/models.js";
export { uuidv7 } from "./ids.js";

/** Klient transakcji: to samo API co PrismaClient, bez metod sterujących połączeniem. */
export type Tx = Prisma.TransactionClient;

export interface CreateDbOptions {
  /** Maksymalna liczba połączeń w puli `pg.Pool` (domyślnie jak w `pg`). */
  max?: number;
}

/**
 * Klient bazy hira_hr. Serwer łączy się rolą hira_hr_app (bez uprawnień właściciela tabel i bez
 * BYPASSRLS), więc tabele domenowe z RLS są dostępne wyłącznie przez withUser (ADR-0037).
 */
export function createDb(connectionString: string, options?: CreateDbOptions): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({
      connectionString,
      ...(options?.max !== undefined ? { max: options.max } : {}),
    }),
  });
}

/** Kto działa: konto Monorise i jego firma, zawsze z tokenu albo sesji Core, nigdy z treści żądania. */
export interface Actor {
  organizationId: string;
  accountId: string;
  /** Tryb wsparcia (ADR-0119): baza odrzuca każdy zapis w transakcjach tej osoby. */
  readOnly?: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(value: string, label: string): string {
  if (!UUID_REGEX.test(value)) {
    throw new Error(`Nieprawidłowy UUID w ${label}`);
  }
  return value;
}

/**
 * Działanie w imieniu osoby z firmy. Ustawia zmienne transakcji `app.organization_id` i `app.account_id`,
 * z których korzystają polityki RLS; po transakcji wartości znikają, więc nie przeciekają między
 * połączeniami z puli. Osoba z `readOnly` (tryb wsparcia, ADR-0119) dostaje transakcję tylko do odczytu.
 */
export async function withUser<T>(db: PrismaClient, actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const organizationId = assertUuid(actor.organizationId, "actor.organizationId");
  const accountId = assertUuid(actor.accountId, "actor.accountId");
  return db.$transaction(async (tx) => {
    if (actor.readOnly) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SELECT set_config('app.organization_id', ${organizationId}, true),
                                set_config('app.account_id', ${accountId}, true),
                                set_config('app.outbox_worker', '', true)`;
    return fn(tx);
  });
}

/**
 * Działanie procesu w tle w kontekście jednej firmy, bez osoby (np. synchronizacja kadr z Core, K-06). Polityki RLS
 * oparte tylko na `app.organization_id` działają jak dla osoby z tej firmy; polityki wymagające konta odmawiają.
 */
export async function withOrganizationSystem<T>(
  db: PrismaClient,
  organizationId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const orgId = assertUuid(organizationId, "organizationId");
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.organization_id', ${orgId}, true),
                                set_config('app.account_id', '', true),
                                set_config('app.outbox_worker', '', true)`;
    return fn(tx);
  });
}

/**
 * Eksport danych firmy (K-26, ADR-0120): odczyt wszystkich danych jednej firmy bez osoby. Transakcja jest tylko
 * do odczytu, a firmę wskazuje Core w odebranym zleceniu.
 */
export async function withCompanyExport<T>(
  db: PrismaClient,
  organizationId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const orgId = assertUuid(organizationId, "organizationId");
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SELECT set_config('app.organization_id', ${orgId}, true),
                                set_config('app.account_id', '', true),
                                set_config('app.outbox_worker', '', true),
                                set_config('app.removed_employee_id', '', true)`;
    return fn(tx);
  });
}

/**
 * Ustawia bieżącą transakcję na usuwanie danych jednej osoby (K-26, ADR-0120). RLS pozwala wtedy wyczyścić wyznaczone
 * pola i usunąć dane bez obowiązku przechowywania, a gdy zlecenie w `person_removals` nie ma terminu przechowywania,
 * także usunąć zatrzymane akta i dzienniki. Bez zlecenia ustawienie nic nie daje.
 */
export async function applyPersonRemovalScope(
  tx: Pick<Tx, "$executeRaw">,
  organizationId: string,
  employeeId: string,
): Promise<void> {
  const orgId = assertUuid(organizationId, "organizationId");
  const empId = assertUuid(employeeId, "employeeId");
  await tx.$executeRaw`SELECT set_config('app.organization_id', ${orgId}, true),
                              set_config('app.account_id', '', true),
                              set_config('app.outbox_worker', '', true),
                              set_config('app.removed_employee_id', ${empId}, true)`;
}

/** Najdłuższe usuwanie jednej tabeli dużej firmy. Zlecenie z Core ma 30 minut na całość. */
const COMPANY_REMOVAL_TIMEOUT_MS = 10 * 60_000;

const companyLockKey = (organizationId: string) => `hirahr:company:${assertUuid(organizationId, "organizationId")}`;

/**
 * Oznacza firmę jako usuwaną (K-26, ADR-0120). Czeka na trwające zapisy zdarzeń tej firmy, a następne już ją pomijają
 * (`isCompanyRemoved`). Bez tego wpisu RLS nie pozwala usunąć danych firmy.
 */
export async function markCompanyRemoved(
  db: PrismaClient,
  { organizationId, requestId }: { readonly organizationId: string; readonly requestId: string },
): Promise<void> {
  const lockKey = companyLockKey(organizationId);
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    await tx.$executeRaw`
      INSERT INTO "public"."company_removals" ("organization_id", "request_id")
      VALUES (${organizationId}::uuid, ${assertUuid(requestId, "requestId")}::uuid)
      ON CONFLICT DO NOTHING`;
  });
}

/** Czy dane firmy już usunięto. Blokada do końca transakcji sprawia, że usuwanie poczeka na jej zapisy. */
export async function isCompanyRemoved(
  tx: Pick<Tx, "$executeRaw" | "$queryRaw">,
  organizationId: string,
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${companyLockKey(organizationId)}, 0))`;
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM "public"."company_removals" WHERE "organization_id" = ${organizationId}::uuid`;
  return rows.length > 0;
}

/**
 * Usuwanie wszystkich danych jednej firmy (K-26, ADR-0120). RLS pozwala wtedy tylko czytać i usuwać wiersze firmy
 * oznaczonej przez `markCompanyRemoved`.
 */
export async function withCompanyRemoval<T>(
  db: PrismaClient,
  organizationId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const validOrganizationId = assertUuid(organizationId, "organizationId");
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.organization_id', ${validOrganizationId}, true),
                                  set_config('app.account_id', '', true),
                                  set_config('app.outbox_worker', '', true),
                                  set_config('app.removed_employee_id', '', true),
                                  set_config('app.company_removal', 'on', true)`;
      return fn(tx);
    },
    { timeout: COMPANY_REMOVAL_TIMEOUT_MS },
  );
}

/**
 * Działanie procesu wysyłającego outbox (`outbox_events`). Ustawia zmienną transakcji
 * `app.outbox_worker = 'true'` przy wyczyszczonym kontekście firmy i konta, dzięki czemu
 * polityki RLS pozwalają wyłącznie odczytać oczekujące zdarzenia i zapisać wynik wysyłki
 * (bez prawa do INSERT i bez możliwości zmiany treści koperty).
 */
export async function withOutboxWorker<T>(db: PrismaClient, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.organization_id', '', true),
                                set_config('app.account_id', '', true),
                                set_config('app.outbox_worker', 'true', true)`;
    return fn(tx);
  });
}
