# Architektura HiraHR

HiraHR to kadry Monorise w przeglądarce, wzorowane zakresem funkcji na Personio dopasowanym do polskiego prawa pracy (ADR-0104). Działa wyłącznie w przeglądarce, bez aplikacji mobilnej i desktopowej. Układ repozytorium powtarza KivoTasks (ADR-0096).

Core jest źródłem tożsamości, pracowników, jednostek, przełożonych i wymiaru pracy; HiraHR przechowuje tylko dane kadrowe powiązane z pracownikiem Core (`employeeId`) i nie kopiuje struktury firmy (ADR-0030).

## Układ przestrzeni roboczej

| Katalog                   | Rola                                                                                                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`                | Jedna aplikacja Next.js (lokalnie port `3600`): strona produktu i API `/api/v1` na `hira.*`, aplikacja w przeglądarce na `hirahr.*`.                                  |
| `packages/contracts`      | Schematy Zod, typy odpowiedzi API (`{ data, meta, error }`, `Capabilities`, `Me`), manifest uprawnień (`HIRAHR_PERMISSIONS`) i gotowe role (`HIRAHR_ROLE_TEMPLATES`). |
| `packages/client`         | Typowany klient HTTP API HiraHR dla przeglądarki (`createClient`, `ApiError`).                                                                                        |
| `packages/db`             | Schemat Prisma 7, migracje PostgreSQL, klient bazy (`createDb`), `uuidv7` i pomocnik RLS `withUser`.                                                                  |
| `openapi/hirahr-api.json` | Opis OpenAPI 3.1 generowany deterministycznie z katalogu ścieżek i schematów Zod.                                                                                     |

## Routing według hosta (`apps/web/src/proxy.ts` i `src/lib/hosts.ts`)

- `hira.monorise.studio` (lokalnie `hira.localhost:3600`): wyświetla stronę produktu (`src/app/(site)/`) oraz udostępnia API `/api/v1/*`. Ścieżki `/app` i `/app/*` na tym hoście zwracają `404`.
- `hirahr.monorise.studio` (lokalnie `hirahr.localhost:3600`): przepisuje wszystkie ścieżki poza `/api/*` pod `/app/*` (`src/app/app/`). Lista hostów aplikacji może być nadpisana zmienną `HIRAHR_APP_HOSTS`.
- Żądania wstępne CORS (`OPTIONS /api/*`) przepuszczają wyłącznie adresy z `HIRAHR_ALLOWED_ORIGINS`.

## Logowanie i integracja z MonoriseCore

- **Sesja przeglądarki (BFF, ADR-0050):** `apps/web/src/server/auth.ts` tworzy instancję `createWebAuth` z `@monorise-team/auth/next` dla klienta `hirahr-web` i obu zasobów (`HIRAHR_API_URL` oraz `CORE_API_URL`). Sesje trafiają do `auth.sessions` (`src/server/sessions.ts`), a tokeny są zaszyfrowane kluczem `HIRAHR_SESSION_SECRET`.
- **Trasy logowania:** `/api/auth/sign-in`, `/api/auth/callback`, `/api/auth/sign-out`.
- **Tożsamość żądania:** wyłącznie `requireUser(request)` w `src/server/auth.ts`. Zwraca `Caller` (`organizationId`, `accountId`, `employeeId`, `context`, `session`, `token`).
- **Klient Core SDK (`src/server/core.ts` i `src/server/core-machine.ts`):**
  - `createUserCoreClient(session)`: wywołania w imieniu zalogowanej osoby (`GET /core/v1/me` dla `GET /api/v1/me`).
  - `getMachineCoreClient()`: token maszynowy OAuth 2.1 (`client_credentials`, zakresy `core:permissions.read core:directory.read core:events.read core:notifications.send core:audit.write`), buforowany do 30 s przed wygaśnięciem z pojedynczym odświeżaniem w locie (`single-flight`).
  - Oba klienty ponawiają żądania przy krótkich błędach sieci i statusach `429`, `502`, `503`, `504` (`DEFAULT_CORE_RETRY`: 3 próby, 200 do 2000 ms). Przy trwałej awarii serwer odmawia bezpiecznie kodem `503` (fail-closed).

## Kartoteka (etap 1)

- **Katalog Core (`src/server/core-directory.ts`):** pracownicy i ich członkostwa w jednostkach z `directory/employees` i `directory/unit-members` (token maszynowy), w pamięci 60 s z jednym pobraniem naraz na firmę. Błąd Core daje `503` i nie trafia do pamięci (fail-closed), bo od członkostw zależy widoczność kartotek. Nazwy jednostek: `GET /core/v1/units` w imieniu osoby (tylko sesja przeglądarki).
- **Dostęp (`src/server/people-access.ts`):** sama osoba zawsze widzi swoją kartę; `employees.read`/`update` obejmuje osobę przy zakresie firmy, przy zakresie jednostek, gdy osoba jest członkiem jednej z nich (poddrzewo z migawki), albo przy `RESOURCE` z jej `employeeId`. Dane wrażliwe: sama osoba (odczyt) albo `sensitive.*` w zakresie całej firmy.
- **Serwisy:** `people-service.ts` (lista, karta, kartoteka, dane wrażliwe z dziennikiem, umowy, jednostki), `positions-service.ts`, `pagination.ts`.
- **Interfejs:** `components/PeopleView.tsx` (lista z wyszukiwaniem i filtrem jednostki), `components/PersonView.tsx` (karta, także „Mój profil”) z `ContractsSection.tsx` i `SensitiveSection.tsx` (dane ukryte do kliknięcia „Pokaż”, dziennik), `components/PositionsView.tsx`; pomocnicze `people-ui.ts` i `api-errors.ts`. Trasy widoków: `#moj-profil`, `#ludzie`, `#osoba/<id>`, `#urlopy`, `#ustawienia/wyglad`, `#ustawienia/stanowiska`.

## Urlopy i nieobecności (etap 2)

- **Kalendarz pracy (`src/lib/polish-calendar.ts`, wspólny dla serwera i interfejsu):** 14 polskich dni ustawowo wolnych (10 stałych z Wigilią od 2025 roku, Wielkanoc z algorytmu Meeusa, Poniedziałek Wielkanocny, Zielone Świątki, Boże Ciało) i `countWorkingDays(from, to, schedule)`: dzień pracy to dzień z wymiarem pracy z Core większym od zera, który nie jest świętem; bez wymiaru poniedziałek–piątek. Ten sam sposób liczenia co w TimoTime.
- **Katalog Core:** `core-directory.ts` trzyma też `scheduleByEmployee` (`effectiveWorkSchedule`, minuty na dzień tygodnia ISO) i `leadersByUnit` (członkostwa z rolą `LEADER`, adresaci e-maili o wnioskach urlopowych).
- **Dostęp (`src/server/leave-service.ts`, `leaveAccessFor`):**
  - sama osoba widzi swoje saldo i wnioski bez ról; składa wnioski z `leave.request` (status „oczekuje”),
  - `leave.approve` obejmujące osobę: wgląd i decyzja o oczekujących wnioskach, nigdy własnych,
  - `leave.manage` obejmujące osobę (kadry): saldo na rok, wpis za osobę (od razu zaakceptowany), wycofanie każdego aktywnego wpisu, decyzje,
  - zwolnienie lekarskie (dana o zdrowiu) wpisują i widzą tylko kadry z `leave.manage` w zakresie całej firmy oraz sama osoba; inni widzą je jako „Nieobecność” bez rodzaju i uwag, a na liście wniosków osoby go nie widzą,
  - kalendarz zespołu: pełny wgląd (rodzaj, oczekujące) jak wyżej, a osoby z tych samych jednostek i z `employees.read` widzą tylko zaakceptowane nieobecności bez rodzaju.
- **Saldo:** wymiar + urlop zaległy − wykorzystane (zaakceptowane) − zaplanowane (oczekujące) dla urlopu wypoczynkowego i na żądanie w danym roku. Podpowiedź wymiaru: podstawa 20/26 × etat obecnej umowy o pracę, w górę do pełnego dnia (art. 154 § 2 KP). Urlop na żądanie najwyżej 4 dni w roku (art. 167² KP), urlop z puli nie przechodzi przez przełom roku.
- **Wyścigi:** tworzenie wniosku, decyzja i zmiana salda biorą blokadę transakcji jednej osoby (`pg_advisory_xact_lock`); nakładanie się aktywnych wpisów blokuje też baza (EXCLUDE), a `isOverlapViolation` zamienia ten błąd na `409`.
- **Interfejs:** `components/LeaveView.tsx` (widok `#urlopy`: moje saldo z wyborem roku, do akceptacji, moje wnioski, kalendarz), `components/LeaveParts.tsx` (saldo, lista wniosków z akcjami z `access`, okno wniosku z podglądem dni pracy, okno salda z podpowiedzią z etatu), `components/TeamCalendar.tsx` (miesiąc, filtr jednostki, weekendy i święta), `components/LeaveSection.tsx` (urlopy na karcie osoby i w „Mój profil”: saldo, ostatnie wnioski, „Ustal saldo” i „Wpisz nieobecność” dla kadr); wspólne formatowanie w `src/lib/leave-format.ts` re-eksportowane przez `leave-ui.ts`.
- **Powiadomienia e-mail (etap 2b, `src/server/leave-notifications.ts`):** po zatwierdzeniu transakcji HiraHR wysyła e-maile w trybie best-effort przez MonoriseCore (`POST /core/v1/organizations/{id}/notifications`, kategoria `hirahr.leave`, zakres `core:notifications.send`, klucz `Idempotency-Key` i limit 3 s) z linkiem `${HIRAHR_APP_URL}/#urlopy`. Własny wniosek `PENDING` i wycofanie własnego zaakceptowanego wniosku trafiają do aktywnych liderów jednostek pracownika z `canDecide`; decyzja, wpis kadr dla innej osoby i wycofanie przez inną osobę trafiają do pracownika (wycofanie własnego `PENDING` i wpis za samego siebie nie wysyłają e-maila). Zwolnienie lekarskie w wiadomościach do liderów jest maskowane jako „Nieobecność” bez uwag, a pracownik widzi jego prawdziwy rodzaj. Ograniczenie: adresatami są wyłącznie liderzy bezpośrednich jednostek pracownika (bez jednostek nadrzędnych), ponieważ maszynowy katalog Core nie udostępnia drzewa jednostek.

## Akta osobowe (etap 3)

- **Magazyn plików (`src/server/file-storage.ts`, `src/server/document-helpers.ts`):** obiekty leżą w magazynie zgodnym z S3 (lokalnie MinIO z `pnpm storage:up`, zmienne `HIRAHR_S3_*`) pod kluczem `documents/<organizationId>/<employeeId>/<documentId>` bez nazwy pliku od użytkownika. Klient S3 jest buforowany w `globalThis.__hirahrS3Client`, ma limity czasu połączenia i żądania, a błędy mapuje na `503`. Typ pliku jest rozpoznawany wyłącznie z bajtów magicznych (PDF, PNG, JPEG, GIF, WebP oraz DOCX/XLSX/ODT/ODS po sygnaturze ZIP i rozszerzeniu); nieobsługiwane formaty dają `422` na polu `file`.
- **Szyfrowanie plików (`src/server/field-encryption.ts`):** `encryptBytes`/`decryptBytes` szyfrują zawartość pliku AES-256-GCM kluczami z `HIRAHR_FIELD_ENCRYPTION_KEYS` w formacie binarnym `HRB1` (`HRB1` | 1 B długość `keyId` | `keyId` | 12 B IV | szyfrogram | 16 B tag GCM) z AAD `hirahr:<org>:<documentId>:file`. Pobieranie weryfikuje integralność (tag GCM + SHA-256), ustawia nagłówki bezpieczeństwa (`X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: private, no-cache`, `ETag` z SHA-256, `Content-Disposition` `inline` wyłącznie dla PDF i obrazów) i obsługuje `304 Not Modified` bez dopisywania do dziennika.
- **Kolejność zapisu i limit miejsca (`src/server/documents-service.ts`):** przy wysyłaniu najpierw sprawdzany jest limit rozmiaru (`HIRAHR_DOCUMENT_MAX_BYTES`, domyślnie 25 MB, ograniczony do limitu proxy Next.js minus narzut multipart -> `413 PAYLOAD_TOO_LARGE`), potem plik jest szyfrowany i zapisywany w S3, a wpis w `employee_documents` wraz z wpisem `UPLOAD` w `document_access_log` powstaje w jednej transakcji `withUser` pod blokadą `pg_advisory_xact_lock(hashtextextended('hirahr:documents:' || organization_id, 0))` pilnującą przydziału z Core (`409 STORAGE_QUOTA_EXCEEDED`). Przy błędzie bazy obiekt w S3 jest usuwany best-effort; przy usuwaniu dokumentu transakcja kasuje wiersz i dopisuje `DELETE`, a potem usuwa obiekt w S3.
- **Wspólny limit miejsca firmy (K-22, ADR-0121, `src/server/storage-limit.ts`):** limit zna Core i liczy do niego pliki ze wszystkich aplikacji (domyślnie 10 GB). HiraHR zgłasza swoją sumę dokumentów (`reportProductUsage`, osobny token z samym `core:usage.report`) i w odpowiedzi dostaje przydział: limit firmy minus pliki innych aplikacji. Przydział jest pamiętany najwyżej minutę, raport idzie najwyżej raz na minutę na firmę po dodaniu i usunięciu dokumentu (`createStorageLimit` z `@monorise-team/sdk`). Gdy Core nie odpowiada w 3 s, dokument jest przyjmowany, a raport idzie później. `startStorageUsageJob()` (`src/server/storage-usage-job.ts`, `HIRAHR_STORAGE_USAGE_INTERVAL_MS`, domyślnie co 24 h, pierwszy raz minutę po starcie, `0` wyłącza) przelicza firmy z tabeli `document_organizations`.
- **Dostęp (`src/server/documents-access.ts`):** sama osoba bez uprawnień odczytu widzi wyłącznie własne dokumenty z `visibleToEmployee = true` i nie może dodawać plików; `hirahr.documents.read` lub `hirahr.documents.manage` obejmujące osobę (firma, jednostki z poddrzewem lub `RESOURCE = employeeId`) dają wgląd we wszystkie dokumenty; `hirahr.documents.manage` pozwala dodawać, edytować metadane i usuwać dokumenty. Domyślna widoczność dla pracownika: części `A`, `B`, `C` = `true`; `D`, `E`, `OTHER` = `false`. Osoba spoza zasięgu lub nieistniejąca daje `404`; widoczna przez `employees.read`, ale bez praw do dokumentów (i nie będąca samą sobą) daje `403`; dokument niewidoczny dla pytającego daje `404`. Zużycie miejsca firmy (`GET /api/v1/documents/storage-usage`) widzi każdy z `hirahr.documents.manage` w dowolnym zakresie.
- **Termin przechowywania (`computeRetention`):** liczony z umów o pracę (`EMPLOYMENT_CONTRACT_TYPES`) zgodnie z art. 94 pkt 9b KP: brak umów o pracę -> `NO_EMPLOYMENT_CONTRACT`; trwająca umowa (bez daty końca albo kończąca się dziś lub później) -> `EMPLOYED`; inaczej 31 grudnia roku końca ostatniej umowy o pracę + 10 lat (`expired`, gdy dziś jest po tym dniu).
- **Interfejs (`components/DocumentsSection.tsx`, `documents-ui.ts`):** sekcja „Akta osobowe” (albo „Moje dokumenty” dla osoby bez praw odczytu) na karcie osoby i w „Mój profil”: grupowanie według części A–E i dokumentów dodatkowych z polskimi opisami, linki otwarcia/pobrania, oznaczenie „Widoczny dla pracownika”, linia terminu przechowywania, pasek zużycia miejsca oraz okna dodawania, edycji i usuwania dla kadr. Sekcja znika przy `403`/`404`.

## Uprawnienia, role i kanał zdarzeń

- **Deklaracja:** `packages/contracts/src/permissions.ts` (`definePermissions("hirahr", ...)`):
  - `hirahr.employees.read|update`, `hirahr.sensitive.read|update`, `hirahr.leave.request|approve|manage`, `hirahr.documents.read|manage`, `hirahr.timesheets.export`, `hirahr.labor_costs.manage`, `hirahr.settings.manage`.
  - `hirahr.sensitive.read`, `hirahr.sensitive.update`, `hirahr.timesheets.export`, `hirahr.labor_costs.manage` i `hirahr.settings.manage` mają w manifeście `mfa: true` (ADR-0117): Core wymaga drugiego składnika logowania od każdej osoby z rolą, która je zawiera, a bez niego kończy sesję przy odświeżeniu tokenu (`mfa_required`).
  - Gotowe role: `hirahr.employee` (Pracownik), `hirahr.manager` (Kierownik), `hirahr.hr` (Kadry).
  - Samoobsługa (własna kartoteka, saldo i wnioski) działa dla każdej osoby z dostępem do produktu, bez ról.
- **Rejestracja w Core:** `pnpm permissions:register` (`apps/web/scripts/register-permissions.mjs` i `src/server/core-registration.ts`, zakres `core:permissions.register`). Wysyła idempotentnie najpierw manifest uprawnień, potem szablony ról.
- **Sprawdzanie po stronie serwera (`src/server/permissions.ts`):**
  - Pamięć podręczna `createPermissionCache` (maks. 5 minut, jedna instancja na proces w `globalThis.__hirahrPermissionCache`, odświeżana natychmiast po wzroście `authz_rev`).
  - `assertProductAccess` zwraca `403 PRODUCT_ACCESS_REQUIRED`, gdy `"hirahr"` nie ma w `snapshot.products`.
  - `assertPermission` i `assertPermissionScope` sprawdzają dostęp do produktu oraz uprawnienie lub jego efektywny zakres (`ORGANIZATION` albo `LIMITED` z `unitIds` i `resourceIds`).
  - `capabilitiesFromSnapshot` wylicza `Capabilities` dla `GET /api/v1/me`.
  - **Dane wrażliwe tylko w zakresie całej firmy (ADR-0104):** `canOrganizationWide` i `assertOrganizationWidePermission` uznają `hirahr.sensitive.*`, `hirahr.timesheets.export` (ADR-0122) i `hirahr.labor_costs.manage` (ADR-0128) wyłącznie przy zakresie `ORGANIZATION`; przypisanie ograniczone do jednostek nie daje dostępu (Core nie ma takiego ograniczenia, pilnuje go HiraHR). Lista takich uprawnień: `HIRAHR_ORGANIZATION_ONLY_PERMISSIONS`.
- **Kanał zdarzeń Core (`src/server/event-feed.ts` i `src/instrumentation.ts`, ADR-0100):**
  - W środowisku Node.js `register()` uruchamia `startCoreEventPolling()`, gdy `HIRAHR_EVENT_FEED_INTERVAL_MS > 0` (domyślnie `5000`, `0` wyłącza).
  - Po odebraniu `organization.permissions.changed` natychmiast wywołuje `invalidatePermissionCache({ organizationId, accountId })`.
  - Ograniczenie: pamięć podręczna uprawnień działa w pamięci pojedynczego procesu; przed skalowaniem na wiele instancji potrzebna będzie wspólna pamięć podręczna albo kursor na instancję.
  - Zatwierdzone miesiące czasu pracy z TimoTime: [timesheets.md](timesheets.md). Projekty i czas na nich z KivoTasks: [labor-costs.md](labor-costs.md).

## Ogłoszenia zatrudnienia (integracja K-07, ADR-0123)

HiraHR ogłasza początek i koniec zatrudnienia pracownika innym produktom (np. KivoTasks do list wdrożenia i odejścia) zdarzeniami `hirahr.employment.starting` i `hirahr.employment.ending` przez wspólny outbox (`public.outbox_events`, `resourceType: "employment"`).

- **Ciągłe zatrudnienie (`src/server/employment-events-helpers.ts`):** kolejne umowy jednej osoby łączą się w jedno zatrudnienie, gdy przerwa między nimi nie przekracza 14 dni kalendarzowych (albo się nakładają). Stały identyfikator zatrudnienia to `id` wiersza w `employment_announcements` (wysyłany jako `resourceId`); zmiana dat go nie zmienia, a powrót po dłuższej przerwie tworzy nowe zatrudnienie.
- **Kiedy wysyłamy zdarzenia:**
  - start zatrudnienia ogłaszamy od razu po zapisie umowy, chyba że zaczął się dawniej niż 14 dni temu (uzupełnianie starych umów niczego nie wysyła; start już ogłoszony zostaje ogłoszony),
  - koniec zatrudnienia ogłasza proces w tle najwcześniej 30 dni przed ostatnim dniem pracy (`next_check_on = ostatni_dzień - 30`), a nieogłoszonego końca starszego niż 14 dni nie wysyłamy,
  - przedłużenie, umowa bezterminowa albo usunięcie umowy wycofuje wcześniej ogłoszone daty (`cancelled: true`). W obrębie jednego zatrudnienia `starting` zawsze poprzedza `ending`.
- **Minimum danych:** koperta zawiera wyłącznie `employeeId`, jedną datę (`startDate` albo `lastDay`) i `cancelled` — nigdy rodzaju umowy, stanowiska, wynagrodzenia, imion ani adresów e-mail. Ta sama zasada obowiązuje w logach błędów (`describeOutboxError`).
- **Zapis i proces w tle (`src/server/employment-events.ts`):** `recordEmploymentChanges` działa w tej samej transakcji co `createContract`, `updateContract` i `deleteContract` w `people-service.ts`, pod blokadą doradczą per osoba (`pg_advisory_xact_lock` po zapisie umowy). Wspólny zapis koperty do `outbox_events` został wydzielony z `absence-events.ts` (`nextOutboxResourceVersion`, `writeOutboxEnvelope`). Po zatwierdzeniu transakcji wywoływane jest `flushAbsenceOutbox({ organizationId })`. `runEmploymentAnnouncements` sprawdza wiersze z `next_check_on <= dzisiaj` przez `withOutboxWorker` i uzgadnia każdą osobę w osobnej transakcji `withOrganizationSystem` (błąd jednej osoby nie zatrzymuje reszty), a `startEmploymentAnnouncementsPolling()` z odstępem `config.outboxIntervalMs` jest uruchamiane w `src/instrumentation.ts`.

## Powłoka aplikacji (`apps/web/src/app/app/`)

- Korzysta wyłącznie z `@monorise-team/ui` i tokenów `@monorise-team/tokens` (ADR-0091).
- `HiraHRApp.tsx`: zarządza stanem sesji (`LoadingView`, `SignedOutView` z bezpiecznym powrotem `sanitizeReturnTo`, `LoadErrorView`, `NoAccessView`) i wyborem widoku z fragmentu URL (`app-views.ts`: `#moj-profil`, `#ludzie`, `#urlopy`, `#raporty/<rok>`, `#czas-pracy/<miesiąc>`, `#koszty-pracy/<miesiąc>`, `#ustawienia/…`; stare `#wyglad` i `#stanowiska` działają dalej). Do aplikacji wystarcza dostęp do produktu (samoobsługa).
- `HiraHRShell.tsx`: `AppShell`, zwijany `SidebarShell` z przełącznikiem aplikacji (`AppSwitcher` z `@monorise-team/ui`, adresy z `app-links.ts` przez `@monorise-team/config/apps`, ukryty w podglądzie — ADR-0097 i ADR-0118), paleta poleceń `⌘K` (`CommandPalette`), pomoc skrótów (`ShortcutsHelp` pod `?`) i skróty `g p` (Mój profil), `g l` (Ludzie), `g u` (Urlopy), `g r` (Raporty), `g c` (Czas pracy), `g k` (Koszty pracy), `g o` (Ustawienia), `g w` (Wygląd).
- „Ludzie” widać z `employees.read`, „Raporty” z `employees.read` (nigdy w trybie wsparcia), „Czas pracy” z `timesheets.export`, „Koszty pracy” z `labor_costs.manage`, a „Urlopy” i „Ustawienia” widzi każda osoba z dostępem do produktu.
- „Ustawienia” (`components/SettingsView.tsx`, `SettingsLayout` z `@monorise-team/ui`) mają w pięciu aplikacjach ten sam układ i kolejność: najpierw „Wygląd” (`AppearanceView.tsx`), na końcu sekcje całej firmy, tu „Stanowiska” (`PositionsView.tsx`) z `settings.manage` i „Koszty pracy” (`LaborCostSettingsSection.tsx`) z `labor_costs.manage`. Nowe ustawienie dostaje sekcję tutaj, a nie osobną pozycję w menu.

## Polecenia robocze

```bash
pnpm install && pnpm setup:env && pnpm db:up && pnpm storage:up && pnpm db:migrate
pnpm permissions:register # rejestracja uprawnień i gotowych ról w MonoriseCore
pnpm openapi              # generowanie openapi/hirahr-api.json
pnpm openapi:check        # weryfikacja aktualności openapi/hirahr-api.json
pnpm dev                  # hira.localhost:3600 i hirahr.localhost:3600
pnpm check                # pełne kontrole (wymaga lokalnego PostgreSQL)
pnpm test                 # testy we wszystkich paczkach
pnpm shared:update        # aktualizacja paczek @monorise-team/* do jednej wersji
```
