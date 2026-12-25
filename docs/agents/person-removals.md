# Usunięcie danych osoby (K-26, ADR-0120)

Przykład: firma Acme usuwa w Core dane Jana, którego umowa skończyła się 30 listopada 2026. HiraHR od razu usuwa jego prywatny telefon, rachunek bankowy, notatki i dokumenty dodatkowe. Umowy, akta A–E, zatwierdzone urlopy i miesiące czasu pracy zostają tylko do odczytu do 31.12.2036, a 1 stycznia 2037 znikają razem z plikami.

## Przebieg

1. `event-feed.ts` odbiera zdarzenie `organization.employee.anonymized` z Core i w tej samej transakcji woła `removePersonInTx` (`apps/web/src/server/person-removals.ts`).
2. Zlecenie trafia do tabeli `person_removals` (numer z Core, firma, pracownik, `retained_until`, `confirmed_at`). Tabela nie ma RLS, bo trzyma tylko identyfikatory i daty, a pętla w tle czyta zlecenia wszystkich firm.
3. Usuwane wiersze dokumentów najpierw zapisują swoje `storage_key` w kolejce `person_removal_files` (bez RLS, same identyfikatory).
4. `startPersonRemovals` (`createPersonRemovals` z `@monorise-team/sdk`, zmienna `HIRAHR_PERSON_REMOVALS_INTERVAL_MS`, domyślnie 15 s, `0` wyłącza) najpierw czyści kolejkę plików (`deleteRemovedFiles`), a potem potwierdza w Core tylko zlecenia bez plików czekających w kolejce. Po usunięciu plików zgłasza zmianę zużycia miejsca firmy (`reportStorageChange`). Zakres `core:data_requests.write` ma osobny token (`getDataRequestsCoreClient`).

## Co znika, a co zostaje

| Dane                                                                                                                                               | Od razu | Po terminie    |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------------- |
| `employee_profiles`: `personal_email`, `personal_phone`, `mailing_address`, `emergency_contact`, `bank_account_encrypted`, `id_document_encrypted` | znikają | już ich nie ma |
| Notatki w umowach, saldach, wnioskach urlopowych (`note`, `decision_note`) i dokumentach                                                           | znikają | już ich nie ma |
| Wnioski urlopowe w stanie `PENDING`, `REJECTED` i `CANCELLED`                                                                                      | znikają | już ich nie ma |
| Dokumenty kategorii `OTHER` z plikami i ich wiersze w `document_access_log`                                                                        | znikają | już ich nie ma |
| Czas osoby na projektach (`employee_project_months`) i jej jednostka kosztów (`employee_cost_units`)                                               | znikają | już ich nie ma |
| `core_employee_sync`, `employment_announcements` i sesje (`auth.sessions` po `accountId`)                                                          | znikają | już ich nie ma |
| Umowy, dokumenty A–E z plikami, `date_of_birth`, `home_address`, `pesel_encrypted`                                                                 | zostają | znikają        |
| Zatwierdzone urlopy, salda, `employee_timesheets`, `sensitive_access_log` i `document_access_log` (A–E)                                            | zostają | znikają        |

Powód zatrzymania w Core: `EMPLOYEE_FILES`. Termin: 31 grudnia roku `R + 10`, gdzie `R` to najpóźniejszy rok z `min(koniec umowy, dzień zdarzenia w Europe/Warsaw)` po wszystkich umowach (umowa bez końca liczy się jak dzień zdarzenia), a bez umów rok zdarzenia. Osoba bez umów, dokumentów A–E, zatwierdzonych miesięcy czasu pracy i zatwierdzonych urlopów znika od razu w całości (tak samo, gdy termin już minął), a `retained_until` zostaje puste.

## Ochrona bazy i serwisów

- Transakcja usuwania ustawia `applyPersonRemovalScope` (`app.organization_id`, puste `app.account_id` i `app.outbox_worker`, `app.removed_employee_id`). Samo ustawienie zmiennej bez wiersza w `person_removals` nie daje prawa do zmiany ani usunięcia wiersza.
- Rola `hira_hr_app` dostała `DELETE` na `employee_profiles`, `leave_entitlements`, `leave_requests`, `employee_timesheets`, `sensitive_access_log` i `document_access_log`, ale restrykcyjne polityki pozwalają na `DELETE` wyłącznie w transakcji usuwania z pustym `retained_until`. Dzienniki dostępu nadal nie mają `UPDATE` i nadal przyjmują nowe wpisy o odczytach.
- Wyzwalacze `<table>_person_removal_guard` na `employee_profiles`, `employment_contracts`, `leave_entitlements`, `leave_requests` i `employee_documents` blokują zapisy po zleceniu, a w transakcji usuwania pozwalają wyłącznie wyczyścić wyznaczone kolumny do `NULL`.
- Każdy zapis danych osoby (profil, dane wrażliwe, umowy, dokumenty, urlopy) zaczyna transakcję od `assertPersonWritable`: bierze wspólną blokadę osoby i rzuca `409 CONFLICT`, gdy dane usunięto. Usuwanie bierze blokadę wyłączną, więc czeka na trwające zapisy i czyści też ich dane. Nowy zapis danych osoby też musi od tego zaczynać, przed blokadą wierszy.
- `timesheet-events.ts` zapisuje miesiące z TimoTime dla osoby ze zleceniem z `retained_until` i po cichu pomija zdarzenia dla osoby całkowicie usuniętej.
- `core-employee-sync.ts` i `employment-events.ts` pomijają osoby ze zleceniem w `person_removals`.
- Ostrzeżenia z kolejki plików nie logują kluczy magazynu, nazw plików ani danych osoby. Każdy błąd magazynu zostawia plik w kolejce do następnej próby (S3 zgłasza sukces także dla nieistniejącego pliku, więc `404` oznacza brak kubełka).

## Podgląd zatrzymanych akt

- `requireVisiblePerson` (`people-access.ts`) decyduje, czy osobę widać: z zatrzymanymi aktami tak, a po usunięciu w całości `404`. Uprawnienia są te same co przed usunięciem. Core usuwa członkostwa w jednostkach, więc w praktyce akta widzą osoby z uprawnieniem w zakresie całej firmy.
- Karta osoby i lista ludzi mają pole `removal` (`removedAt`, `retainedUntil`) albo `null`. Pola `access` nie dają wtedy żadnych zmian, więc przyciski znikają. Odczyt PESEL-u i wynagrodzeń oraz pobranie dokumentu nadal trafiają do dziennika.
- `GET /api/v1/people` pomija osoby z usuniętymi danymi, a `removed=true` zwraca tylko te z zatrzymanymi aktami. Filtr „Pokaż” na ekranie „Ludzie” pojawia się, gdy firma ma choć jedną taką osobę.

Testy: `apps/web/test/person-removals-db.test.ts` (PostgreSQL i atrapa Core) oraz `apps/web/test/person-removals.test.ts` (testy jednostkowe bez bazy).
