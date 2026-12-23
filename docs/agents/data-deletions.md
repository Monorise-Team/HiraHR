# Usunięcie danych firmy (K-26, ADR-0120)

Przykład: umowa Acme skończyła się 1 marca, a Anna pobrała eksport. 31 marca Core zleca usunięcie. HiraHR usuwa pliki dokumentów, kartoteki, umowy, urlopy, ewidencję czasu pracy i oba dzienniki dostępu wszystkich osób z Acme, a potem potwierdza to w Core. Dopiero wtedy Core usuwa firmę u siebie.

## Przebieg

1. Core wysyła `organization.data_deletion.requested`. `event-feed.ts` tylko budzi pętlę.
2. `startDataDeletions` (`createDataDeletions` z `@monorise-team/sdk`) odbiera zlecenie z Core. Bez zdarzenia pyta co `HIRAHR_DATA_DELETIONS_INTERVAL_MS` (domyślnie 5 minut, `0` wyłącza).
3. `deleteCompanyData` wpisuje firmę do `company_removals`, usuwa obiekty z magazynu S3 po prefiksie firmy (`documents/<organizationId>/`, także osierocone pliki), a potem usuwa wiersze tabela po tabeli, każdą w osobnej transakcji. Pełny przebieg powtarza, dopóki nic nie zostanie usunięte (najwyżej 5 razy), bo zadania w tle mogły jeszcze zapisać wiersz w trakcie usuwania.
4. Pętla potwierdza zlecenie w Core. Po błędzie wraca ono po 30 minutach, a następna próba usuwa resztę.

## Co znika, a co zostaje

Znika wszystko z danymi firmy, także akta osobowe, umowy, zatwierdzone urlopy, ewidencja czasu pracy i oba dzienniki dostępu trzymane przez 10 lat po usunięciu danych osoby oraz kolejka `person_removal_files`. Obowiązek przechowywania ma firma, a dostała je w eksporcie. Usuwanie niczego nie odszyfrowuje i nie dopisuje wpisów do dzienników dostępu.

| Zostaje              | Powód                                                |
| -------------------- | ---------------------------------------------------- |
| `company_removals`   | znacznik (identyfikator firmy, numer zlecenia, data) |
| `event_feed_cursors` | miejsce w kanale zdarzeń wspólne dla wszystkich firm |
| `processed_events`   | losowe identyfikatory zdarzeń, bez firmy i osoby     |

## Zasady

- Dane firmy usuwa tylko transakcja `withCompanyRemoval` z `@hirahr/db`. RLS pozwala w niej wyłącznie czytać i usuwać wiersze jednej firmy, i to tylko oznaczonej w `company_removals`. Polityki restrykcyjne blokują w niej `INSERT`, `UPDATE` i odczyt bez znacznika.
- Poza trybem usuwania firmy ochrona zatrzymanych akt osoby (`person_removal_delete_only`, `person_removal_scope_delete_guard`, `guard_removed_person_record`) działa tak samo restrykcyjnie jak wcześniej. Prawa `DELETE` na `positions` i `outbox_events` ogranicza restrykcyjna polityka `company_removal_delete_only`, a `person_removals` chroni wyzwalacz `person_removals_delete_guard`.
- Odbiorca zdarzeń pomija firmy z `company_removals` (`skipRemovedCompanies`), więc spóźnione zdarzenie niczego nie odtworzy. Blokada firmy sprawia, że usuwanie czeka na trwający zapis zdarzenia.
- Prefiks magazynu buduje wyłącznie `buildOrganizationDocumentsPrefix` z `document-helpers.ts`, używany także w `buildDocumentStorageKey`. `deleteObjectsByPrefix` z `file-storage.ts` czyści strony `ListObjectsV2` (maksymalnie 10 równoczesnych usunięć), odrzuca pusty prefiks albo bez końcowego `/`, a brak obiektu (`NoSuchKey`) traktuje jak sukces. Logi nie zawierają nazw plików, kluczy magazynu ani danych osobowych.
- Nowa tabela z danymi firmy: dopisz ją do `DELETE_BY_MODEL` (najpierw wiersze zależne) i dodaj w migracji polityki `company_removal_select`, `company_removal_delete` oraz restrykcyjne `company_removal_scope_select`, `company_removal_scope_delete`, `company_removal_no_insert` i `company_removal_no_update`. Każda polityka zezwalająca zaczyna się od `organization_id = current_organization_id()`, bo inaczej baza przestaje używać indeksów firmy (pilnuje tego `packages/db/test/rls-indexes.test.ts`). Tabelę bez danych firmy dopisz do `KEPT_MODELS` z powodem.

Testy: `apps/web/test/data-deletions-db.test.ts` (PostgreSQL i atrapa Core) oraz `apps/web/test/documents-helpers.test.ts` (`deleteObjectsByPrefix`).
