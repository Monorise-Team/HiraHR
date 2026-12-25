# Baza danych HiraHR

HiraHR korzysta z bazy PostgreSQL 17 i Prisma 7 w paczce `packages/db` (`@hirahr/db`, ADR-0096). Lokalnie baza działa w Dockerze na porcie `5437` (kontener `hira-hr-database`), żeby nie kolidować z Core (`5433`), AvenMail (`5434`), TimoTime (`5435`) i KivoTasks (`5436`).

## Role i bazy (`docker/postgres-init.sql`)

- **`hira_hr_owner`**: właściciel baz `hira_hr` oraz `hira_hr_test`, uruchamia migracje (`packages/db/.env`, `pnpm db:migrate`).
- **`hira_hr_app`**: rola aplikacji (`apps/web/.env.local`), nie jest właścicielem tabel, nie ma `SUPERUSER` ani `BYPASSRLS`. Ma `USAGE` na schematach `public` i `auth` oraz `SELECT, INSERT, UPDATE, DELETE` na tabelach (z wyłączeniem `public._prisma_migrations`, na której uprawnienia są cofnięte).

## Tabele w etapie 0 (`packages/db/prisma/schema.prisma`)

Początkowa migracja (`packages/db/prisma/migrations/20261127200000_init/migration.sql`) zakłada wyłącznie tabele techniczne etapu 0 i infrastrukturę RLS:

| Tabela               | Schemat  | RLS | Przeznaczenie                                                                                                                                |
| -------------------- | -------- | --- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions`           | `auth`   | Nie | Zaszyfrowane sesje przeglądarki (BFF, `@monorise-team/auth`). Serwer szuka ich po skrócie identyfikatora z ciasteczka przed poznaniem firmy. |
| `event_feed_cursors` | `public` | Nie | Ostatni przetworzony numer `sequence` dla kanału zdarzeń Core (`id = "core"`). Bez danych firmowych.                                         |
| `processed_events`   | `public` | Nie | Deduplikacja zdarzeń `(consumer, event_id)` dla odbiorcy `@monorise-team/events`. Bez danych firmowych.                                      |

## Tabele etapu 1: kartoteka (`20261127210000_employee_records`)

Wszystkie z `ENABLE` + `FORCE ROW LEVEL SECURITY` i polityką `organization_isolation`. Migracja odbiera domyślne prawa nadane w etapie 0 i nadaje tylko potrzebne.

| Tabela                 | Prawa `hira_hr_app`              | Przeznaczenie                                                                                                                                                                                                   |
| ---------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `positions`            | `SELECT, INSERT, UPDATE`         | Katalog stanowisk; archiwizacja zamiast usuwania; aktywna nazwa unikalna w firmie (indeks częściowy `positions_active_name_key` na `lower(name)`).                                                              |
| `employee_profiles`    | `SELECT, INSERT, UPDATE`         | Kartoteka pracownika Core (`organization_id`, `employee_id`): data urodzenia, kontakty, adresy i kontakt w nagłych wypadkach (JSONB) oraz `pesel_encrypted`, `bank_account_encrypted`, `id_document_encrypted`. |
| `employment_contracts` | `SELECT, INSERT, UPDATE, DELETE` | Umowy z historią; złożony klucz obcy do `positions`; CHECK: data końca dla próbnej i terminowej, etat tylko w umowach o pracę; `salary_encrypted`.                                                              |
| `sensitive_access_log` | `SELECT, INSERT`                 | Dziennik dostępu do danych wrażliwych, tylko do dopisywania; polityka wymaga `actor_account_id = current_account_id()`.                                                                                         |

Kolumny `*_encrypted` mają CHECK na format szyfrogramu (`v1.<klucz>.<iv>.<szyfrogram>.<znacznik>`), więc jawna wartość nie przejdzie. Szyfrowanie: `apps/web/src/server/field-encryption.ts` (AES-256-GCM, losowe IV, AAD = firma, rekord i pole; klucze `HIRAHR_FIELD_ENCRYPTION_KEYS` w formacie `id:base64`, pierwszy szyfruje, wszystkie odszyfrowują; lokalnie tworzy go `pnpm setup:env`).

## Tabele etapu 2: urlopy (`20261128090000_leave`)

Migracja włącza rozszerzenie `btree_gist` (EXCLUDE łączy równość z nakładaniem się zakresów dat). Obie tabele mają `ENABLE` + `FORCE ROW LEVEL SECURITY` z polityką `organization_isolation`; rola aplikacji nie ma `DELETE` (wnioski się wycofuje albo odrzuca, salda nadpisuje).

| Tabela               | Prawa `hira_hr_app`      | Przeznaczenie                                                                                                                                                                                                                                                                                         |
| -------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leave_entitlements` | `SELECT, INSERT, UPDATE` | Saldo na rok (klucz: firma, pracownik, rok): podstawa 20/26, wymiar, urlop zaległy, uwagi. CHECK: rok 2000–2100, podstawa 20 albo 26, dni 0–100.                                                                                                                                                      |
| `leave_requests`     | `SELECT, INSERT, UPDATE` | Wnioski i wpisy nieobecności z liczbą dni pracy policzoną przy złożeniu. CHECK: koniec po początku, 1–366 dni pracy, urlop wypoczynkowy i na żądanie w jednym roku, decyzja ma autora i czas. `leave_requests_no_overlap`: aktywne (oczekujące i zaakceptowane) wpisy jednej osoby się nie nakładają. |

## Tabele etapu 3: akta osobowe (`20261201090000_documents`)

Obie tabele mają `ENABLE` + `FORCE ROW LEVEL SECURITY` z polityką `organization_isolation`. Pliki są szyfrowane w aplikacji (AES-256-GCM, format `HRB1`) i przechowywane w magazynie zgodnym z S3; baza trzyma wyłącznie metadane i dziennik zdarzeń.

| Tabela                | Prawa `hira_hr_app`              | Przeznaczenie                                                                                                                                                                                                                               |
| --------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `employee_documents`  | `SELECT, INSERT, UPDATE, DELETE` | Metadane dokumentów w częściach `A`–`E` i `OTHER`: tytuł, oczyszczona nazwa pliku, wykryty typ MIME, rozmiar (CHECK 1 B–100 MB), SHA-256, unikalny `storage_key`, `encryption_key_id`, data dokumentu, `visible_to_employee`, uwagi, autor. |
| `document_access_log` | `SELECT, INSERT`                 | Dziennik operacji na aktach (`UPLOAD`, `DOWNLOAD`, `UPDATE`, `DELETE`), tylko do dopisywania; polityka RLS wymaga `actor_account_id = current_account_id()`.                                                                                |

## Tabela integracji K-07: ogłoszenia zatrudnienia (`20261222190000_employment_announcements`)

Migracja zakłada tabelę `public.employment_announcements`, która przechowuje identyfikator każdego ciągłego zatrudnienia (`id`, wysyłany jako `resourceId` zdarzeń `hirahr.employment.starting` i `hirahr.employment.ending`), ostatnio ogłoszone daty (`announced_start_date`, `announced_last_day`) oraz dzień ponownego sprawdzenia końca zatrudnienia (`next_check_on`).

| Tabela                     | Prawa `hira_hr_app`              | Przeznaczenie                                                                                                                                                                                                                                                       |
| -------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `employment_announcements` | `SELECT, INSERT, UPDATE, DELETE` | Ogłoszony stan zatrudnienia (`organization_id`, `employee_id`, `contract_id`, `announced_start_date`, `announced_last_day`, `next_check_on`). Indeksy na `(organization_id, employee_id)` i `(next_check_on)`. CHECK: `announced_last_day >= announced_start_date`. |

- **Brak klucza obcego na `contract_id` (celowo):** wiersz musi przetrwać usunięcie umowy, aby można było wysłać wycofanie (`cancelled: true`) wcześniej ogłoszonych dat.
- **RLS i rola procesu w tle:** tabela ma `ENABLE` + `FORCE ROW LEVEL SECURITY` z polityką `organization_isolation` oraz `worker_read` (`FOR SELECT USING (is_outbox_worker())`), dokładnie jak `core_employee_sync`. Uprawnienia procesu w tle na `employment_contracts` nie są rozszerzane.
- **Uzupełnienie (backfill):** w tej samej migracji każda osoba z umową o `end_date >= CURRENT_DATE` bez istniejącego wiersza dostaje jeden wiersz wskazujący umowę z najpóźniejszą datą końca, bez ogłoszonych dat i z `next_check_on = CURRENT_DATE`, żeby istniejące umowy terminowe również ogłosiły swój koniec w odpowiednim czasie. Z uwagi na `FORCE ROW LEVEL SECURITY` operacja jest objęta tymczasowym `NO FORCE` i przywróceniem `FORCE` na obu tabelach.

## Tabela integracji K-11: ewidencja czasu pracy (`20261222210000_employee_timesheets`)

`public.employee_timesheets` ma jeden wiersz na osobę i miesiąc (klucz: firma, pracownik, `month` jako `RRRR-MM`): stan `APPROVED` albo `REOPENED`, `resource_version`, numer zatwierdzenia, dni i sumy (JSONB) oraz daty. Opis działania: [timesheets.md](timesheets.md).

- **Prawa `hira_hr_app`:** `SELECT, INSERT, UPDATE`, bez `DELETE`, bo to dokumentacja pracownicza.
- **RLS (`ENABLE` + `FORCE`):** czyta cała firma w swoim kontekście (`organization_read`), a zapis wymaga kontekstu firmy bez osoby (`system_insert`, `system_update`), więc żadne żądanie użytkownika nie zmieni zatwierdzonych godzin.
- **CHECK:** poprawny miesiąc, dodatnie wersje, komplet dni, sum i daty zatwierdzenia albo nic, a `APPROVED` zawsze z kompletem.

## Tabele integracji K-19: koszty pracy (`20261225150000_labor_costs`)

Koszt osoby nigdzie się nie zapisuje. W bazie są tylko dane do liczenia i znacznik przekazania. Opis działania: [labor-costs.md](labor-costs.md).

| Tabela                    | Kto zapisuje               | Przeznaczenie                                                                                          |
| ------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `labor_cost_settings`     | osoba z firmy              | Narzuty trzech rodzajów umów w setnych częściach procentu, `NULL` bez wpisanego procentu.              |
| `employee_cost_units`     | osoba z firmy              | Jednostka kosztów osoby z kilku jednostek.                                                             |
| `kivotasks_projects`      | odbiór zdarzeń (bez osoby) | Nazwa projektu z KivoTasks z `resource_version`.                                                       |
| `employee_project_months` | odbiór zdarzeń (bez osoby) | Minuty osoby na projektach w miesiącu (`projects` JSONB) i `other_minutes` z `resource_version`.       |
| `labor_cost_publications` | osoba z firmy              | Przekazany miesiąc: `revision`, `fingerprint`, liczba osób i braków, kto i kiedy. Bez kwot i bez osób. |

- **RLS (`ENABLE` + `FORCE`):** odczyt w kontekście firmy, zapis według kolumny wyżej (`user_*` wymaga osoby, `system_*` jej braku). `DELETE` działa tylko przy usuwaniu danych firmy albo osoby; wyjątkiem jest `employee_cost_units`, z której kadry mogą wycofać wybór.
- **Usunięcie danych osoby:** `employee_cost_units` i `employee_project_months` znikają od razu, a restrykcyjne polityki `person_removal_no_insert` i `person_removal_no_update` nie wpuszczą spóźnionego zdarzenia.

## Tabela integracji K-22: firmy z dokumentami (`20261222220000_document_organizations`)

`public.document_organizations` ma tylko identyfikatory firm, które dodały dokument, bez danych firmowych i bez RLS. Wpis powstaje w transakcji dodania dokumentu. Przeliczenie zużycia miejsca raz na dobę bierze z niej firmy, a sumę plików każdej z nich liczy przez `withOrganizationSystem`, czyli pod jej RLS (ADR-0121).

## Tabele integracji K-26: usuwanie danych osoby (`20261223100000_person_removals`)

Migracja zakłada dwie tabele bez RLS (same identyfikatory i daty): `public.person_removals` (zlecenia z Core z unikalną parą `(organization_id, employee_id)`, bez `DELETE`) oraz `public.person_removal_files` (kolejka kluczy S3 do usunięcia, klucz obcy `request_id` do `person_removals`). Rola `hira_hr_app` dostaje `DELETE` na `employee_profiles`, `leave_entitlements`, `leave_requests`, `employee_timesheets`, `sensitive_access_log` i `document_access_log`, ograniczony restrykcyjnymi politykami do funkcji `is_person_purge` (wymaga zlecenia bez `retained_until` i pustego `app.account_id`). Wyzwalacze `<table>_person_removal_guard` na `employee_profiles`, `employment_contracts`, `leave_entitlements`, `leave_requests` i `employee_documents` blokują zmiany i dopisywanie po zleceniu, a w transakcji usuwania pozwalają wyłącznie wyczyścić wyznaczone kolumny do `NULL`. Szczegóły: [person-removals.md](person-removals.md).

## Tabela integracji K-26: usuwanie danych firmy (`20261224090000_company_removals`)

Migracja zakłada tabelę `public.company_removals` bez RLS (znacznik z `organization_id`, `request_id` i `created_at`, tylko `SELECT` i `INSERT`), funkcję `is_company_removal(uuid)` oraz polityki trybu usuwania na wszystkich tabelach z RLS (odczyt i usuwanie jednej oznaczonej firmy, blokada `INSERT` i `UPDATE` w tym trybie). Nadaje też `DELETE` na `positions` i `outbox_events` (zablokowany poza trybem usuwania polityką `company_removal_delete_only`) oraz na `person_removals` (chroniony wyzwalaczem `person_removals_delete_guard`). Istniejące restrykcyjne polityki `DELETE` i funkcja `guard_removed_person_record` dopuszczają usuwanie w trybie usuwania firmy bez zmiany zachowania poza tym trybem. Szczegóły: [data-deletions.md](data-deletions.md).

## Funkcje pomocnicze RLS i `withUser`

Migracja początkowa definiuje dwie stabilne funkcje SQL odczytujące zmienne lokalne transakcji:

- `public.current_organization_id() RETURNS uuid` (czyta `app.organization_id`),
- `public.current_account_id() RETURNS uuid` (czyta `app.account_id`).

Po stronie TypeScript ustawia je wyłącznie `withUser(db, actor, fn)` w `packages/db/src/index.ts`:

- waliduje format UUID w `actor.organizationId` i `actor.accountId` przed otwarciem transakcji,
- uruchamia `SELECT set_config('app.organization_id', ..., true), set_config('app.account_id', ..., true)` wewnątrz `db.$transaction`,
- po zakończeniu transakcji zmienne znikają i nie przeciekają na inne połączenia z puli.

## Zasady dla nowych tabel (od etapu 1)

1. Edytuj `packages/db/prisma/schema.prisma` i wygeneruj nową migrację (`pnpm --filter @hirahr/db exec prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`) do nowego katalogu w `packages/db/prisma/migrations/`.
2. Każda tabela z danymi osób albo firm musi dostać w tej samej migracji:
   - `ALTER TABLE ... ENABLE ROW LEVEL SECURITY;`
   - `ALTER TABLE ... FORCE ROW LEVEL SECURITY;`
   - polityki `USING` i `WITH CHECK` korzystające z `public.current_organization_id()` (oraz ewentualnie `public.current_account_id()` lub zakresu jednostek/zasobów).
3. Dodaj testy izolacji w `packages/db/test/rls.test.ts` i `apps/web/test/tenant-isolation.test.ts` (`checkTenantIsolation` z `@monorise-team/testing`).
4. Zmiany w strukturze bazy scalamy dopiero po zgodzie właściciela projektu.

## Testy bazy

- `packages/db/test/rls.test.ts`: sprawdza uprawnienia roli `hira_hr_app`, zachowanie `withUser` i funkcji RLS na tabeli tymczasowej z `ENABLE` + `FORCE ROW LEVEL SECURITY`, tabele techniczne, odmowę dostępu do `public._prisma_migrations` oraz RLS, CHECK i ograniczenia w tabelach kartoteki, urlopów i akt osobowych (w tym brak `UPDATE`/`DELETE` i wymóg aktora w `document_access_log`).
- `apps/web/test/tenant-isolation.test.ts`: sprawdza separację między firmami przez `checkTenantIsolation` z `@monorise-team/testing`.
- Oba pliki wymagają działającego PostgreSQL (`pnpm db:up && pnpm db:migrate`).
