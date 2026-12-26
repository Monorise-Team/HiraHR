# HiraHR

Kadry Monorise w przeglądarce: kartoteka pracowników, umowy i stanowiska, urlopy i nieobecności oraz akta osobowe. Zakresem funkcji wzorujemy się na Personio dopasowanym do polskiego prawa pracy ([ADR-0104](https://github.com/Monorise-Team/MonoriseDocumentation/blob/main/adr/ADR-0104-hirahr-personio-polish-labour-law.md)). Logowanie, firmy, pracownicy, jednostki i uprawnienia pochodzą z MonoriseCore.

## Etapy

| Etap | Zakres                                                                                                        | Stan   |
| ---- | ------------------------------------------------------------------------------------------------------------- | ------ |
| 0    | szkielet: logowanie przez Core, `/me`, uprawnienia i role, kanał zdarzeń, powłoka aplikacji, strona           | gotowy |
| 1    | kartoteka: dane kadrowe, umowy z historią, stanowiska, dane wrażliwe szyfrowane, dziennik dostępu             | gotowy |
| 2    | urlopy i nieobecności: salda 20/26 dni, wnioski, akceptacja kierownika, kalendarz zespołu, e-maile przez Core | gotowy |
| 3    | dokumenty: akta osobowe w częściach A–E, magazyn zgodny z S3, terminy przechowywania                          | gotowy |

## Integracje

- **K-05 (ADR-0105):** zatwierdzone i anulowane nieobecności idą do kanału zdarzeń Core (`hirahr.absence.*`, bez rodzaju nieobecności) przez outbox z ponawianiem.
- **K-06 (ADR-0106):** stan kadrowy z umów (stanowisko bieżącej umowy, grafik z etatu, status `ACTIVE`/`FORMER`) idzie do Core przez `updateHrEmployee` (osobny token z zakresem `core:employees.sync`). Zmiana umowy zapisuje zadanie w `core_employee_sync`; proces w tle wykonuje je z ponawianiem i przestawia na najbliższą przyszłą datę zmiany umowy (aneks od 1 stycznia wchodzi 1 stycznia). Konta logowania HiraHR nie zmienia. Kadry z `employees.update` dla całej firmy zatrudniają też nowe osoby (`POST /api/v1/people`, przycisk „Dodaj pracownika” na liście ludzi): HiraHR zakłada pracownika w Core przez `createHrEmployee`, a konto i zaproszenie wysyła Owner w Portalu.
- **K-07 (ADR-0123):** początek i koniec zatrudnienia (ciągły okres pracy z umów z przerwą do 14 dni) idą do kanału zdarzeń Core przez wspólny outbox (`hirahr.employment.starting`, `hirahr.employment.ending`, tylko `employeeId`, jedna data i `cancelled`): start od razu (jeśli nie starszy niż 14 dni), koniec najwcześniej 30 dni przed ostatnim dniem przez zadanie w tle na tabeli `employment_announcements`, a przedłużenie lub usunięcie wycofuje ogłoszone daty (`cancelled: true`).
- **K-11 (ADR-0122):** miesiące czasu pracy zatwierdzone w TimoTime przychodzą kanałem zdarzeń Core (`timotime.timesheet.approved`, `timotime.timesheet.reopened`) i tworzą ewidencję czasu pracy osoby. Kadry z `hirahr.timesheets.export` dostają zestawienie miesiąca firmy i CSV dla płac z wpisem w dzienniku firmy. Szczegóły: [ewidencja czasu pracy](docs/agents/timesheets.md).
- **K-19 (ADR-0128):** kadry z `hirahr.labor_costs.manage` widzą szacunkowy koszt pracy miesiąca z umów, godzin z TimoTime i czasu na projektach z KivoTasks, a po kliknięciu przekazują go do FynraFinance (`hirahr.labor_cost.month_published`). Wychodzą tylko sumy od trzech osób, koszt pojedynczej osoby zostaje w HiraHR. Szczegóły: [koszty pracy](docs/agents/labor-costs.md).
- **K-26 (ADR-0120):** po zdarzeniu `organization.employee.anonymized` z Core HiraHR od razu usuwa kontakty prywatne, numer konta, numer dokumentu tożsamości, notatki, dokumenty dodatkowe, niezatwierdzone urlopy i sesje. Akta A–E, umowy, zatwierdzone urlopy i miesiące czasu pracy zostają tylko do odczytu przez 10 lat (potem znikają razem z plikami przez kolejkę `person_removal_files`), a wynik potwierdza osobna pętla (`HIRAHR_PERSON_REMOVALS_INTERVAL_MS`). Po zdarzeniu `organization.data_export.requested` pętla eksportu (`HIRAHR_DATA_EXPORTS_INTERVAL_MS`) pakuje dane firmy i odszyfrowane dokumenty do archiwum w Core. Po zdarzeniu `organization.data_deletion.requested` pętla usuwania (`HIRAHR_DATA_DELETIONS_INTERVAL_MS`) kasuje pliki i wszystkie wiersze firmy, w tym zatrzymane akta osobowe i dzienniki dostępu, po czym potwierdza wykonanie w Core. Szczegóły: [usuwanie danych osoby](docs/agents/person-removals.md), [eksport danych firmy](docs/agents/data-exports.md), [usuwanie danych firmy](docs/agents/data-deletions.md).
- **Tryb wsparcia (K-24, ADR-0119):** gdy Owner zgodzi się na dostęp serwisowy, operator Monorise ogląda listę osób, umowy, stanowiska i miesiące czasu pracy. Niczego nie zmienia i nie widzi danych osobowych, wynagrodzeń, urlopów ani dokumentów, a każdy obejrzany widok trafia do dziennika firmy. Szczegóły: [tryb wsparcia](docs/agents/support-mode.md).
- **Kalendarz dni wolnych (ADR-0107):** dni urlopu liczy z kalendarza firmy w Core (`getProductDirectoryCalendar`: święta ustawowe i dni wolne firmy z Portalu), z pamięcią na firmę i rok czyszczoną przez `organization.calendar.updated`; gdy kalendarza nie da się pobrać, odpowiada `503` zamiast liczyć z domysłem. Kalendarz zespołu w przeglądarce pokazuje na razie tylko święta ustawowe.
- **Przełącznik aplikacji (K-23, ADR-0118):** `GET /api/v1/me` przekazuje pole `apps` (`products`, `portal`) z MonoriseCore. Ikona siatki w nagłówku paska bocznego otwiera inne dostępne aplikacje przez ich trasę `/api/auth/sign-in` z `login_hint`, dzięki czemu osoba zostaje na tym samym koncie. W środowiskach podglądu przełącznik się ukrywa, bo nie mają jeszcze stałych adresów (ADR-0097).

## Części

| Katalog              | Co to jest                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/web`           | Next.js na porcie 3600: `hira.localhost` (strona i API `/api/v1`), `hirahr.localhost` (aplikacja) |
| `packages/contracts` | schematy Zod, typy API, manifest uprawnień `hirahr.*` i gotowe role                               |
| `packages/db`        | Prisma 7 z RLS, lokalnie PostgreSQL w Dockerze na porcie 5437                                     |
| `packages/client`    | typowany klient API dla przeglądarki                                                              |

Szczegóły dla agentów: [architektura](docs/agents/architecture.md), [API](docs/agents/api.md), [baza](docs/agents/database.md), [ewidencja czasu pracy](docs/agents/timesheets.md), [koszty pracy](docs/agents/labor-costs.md), [raporty kadrowe](docs/agents/reports.md), [usuwanie danych osoby](docs/agents/person-removals.md), [eksport danych firmy](docs/agents/data-exports.md), [usuwanie danych firmy](docs/agents/data-deletions.md).

## Uruchomienie lokalnie

Wymaga działającego MonoriseCore (`Repos/MonoriseCore`, porty 3100 i 3200) z klientem `hirahr-web` z `pnpm oauth:seed`.

```bash
pnpm install
pnpm setup:env      # apps/web/.env.local i packages/db/.env
pnpm db:up          # PostgreSQL hira-hr-database na porcie 5437
pnpm storage:up     # MinIO hira-hr-file-storage na porcie 9038 (akta osobowe)
pnpm db:migrate     # migracje w bazie roboczej i testowej
pnpm permissions:register
pnpm dev            # http://hirahr.localhost:3600
```

Firma potrzebuje dostępu do produktu (`pnpm entitlement:grant -- --organization <domena> --product hirahr` w MonoriseCore), a osoba dostępu do aplikacji w Portalu.

`pnpm check` uruchamia formatowanie, zgodność wersji, OpenAPI, lint, typy, testy (z lokalną bazą) i budowę.

## Kontener dla serwerów

Aplikacja działa na serwerach jako obraz kontenera (ADR-0125). Workflow `Containers` buduje go wspólnym przepisem z [Monorise-Team/.github](https://github.com/Monorise-Team/.github/tree/main/containers) i uruchamia z pustą bazą oraz atrapą Core. Ustawienia próby są w `apps/web/container.json`.

- Obraz nie zawiera adresów ani sekretów: serwer bierze je ze zmiennych środowiskowych. Nazwę, pod którą działa aplikacja, poznaje z `HIRAHR_APP_URL`.
- Wymagane ustawienia wymienia `apps/web/src/server/required-settings.ts`. Gdy na serwerze któregoś brakuje, `/api/v1/health` zwraca błąd, a jego nazwa jest w logach. Nowe wymagane ustawienie dopisz tam i do `container.json`.
- Obraz `tools` służy do migracji (`pnpm --filter "./packages/db" run migrate:deploy`) i rejestracji uprawnień (`pnpm --filter "./apps/web" run permissions:register`).
- Na serwery testowe kod wchodzi tylko z gałęzi `preview` (ADR-0097): przy pull requeście wydania albo po `gh workflow run deploy-preview.yml`. Kroki opisuje [README organizacji](https://github.com/Monorise-Team/.github#wdrożenia-na-serwery-testowe).
