# Eksport danych firmy (K-26, ADR-0120)

Przykład: Anna, Owner Acme, zleca eksport w Portalu. HiraHR odbiera swoją część, pakuje dane kadrowe i odszyfrowane pliki akt osobowych całej firmy do archiwum `hirahr-1.zip` i wysyła je do magazynu Core. Anna pobiera plik w Portalu i otwiera tabele w Excelu.

## Przebieg

1. Core wysyła `organization.data_export.requested`. `event-feed.ts` tylko budzi pętlę, niczego nie zapisuje.
2. `startDataExports` (`createDataExports` z `@monorise-team/sdk/exports`) odbiera część z Core, pakuje dane i odszyfrowane pliki, wysyła archiwum i potwierdza część. Bez zdarzenia pyta Core co `HIRAHR_DATA_EXPORTS_INTERVAL_MS` (domyślnie 5 minut, `0` wyłącza). Używa tego samego klienta z zakresem `core:data_requests.write` co usuwanie danych osoby (`getDataRequestsCoreClient`).
3. Po błędzie część wraca z Core, gdy minie jej dzierżawa (30 minut). W logu pojawia się tylko numer eksportu i bezpieczny opis błędu.

## Zawartość

| Tabela                        | Co zawiera                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `stanowiska`                  | katalog stanowisk pracy w firmie                                                                              |
| `dane-pracownikow`            | kartoteki pracowników z odszyfrowanym PESEL, numerem rachunku i numerem dokumentu tożsamości                  |
| `umowy`                       | umowy z historią zatrudnienia i odszyfrowanym wynagrodzeniem (kwota, waluta, okres)                           |
| `wymiar-urlopow`              | roczne salda urlopu wypoczynkowego                                                                            |
| `wnioski-urlopowe`            | wnioski i wpisy nieobecności z decyzjami                                                                      |
| `dokumenty`                   | metadane dokumentów z akt osobowych (części A do E) i dodatkowych, z kolumnami `fileIncluded` i `archivePath` |
| `ewidencja-czasu`             | zatwierdzone w TimoTime miesiące czasu pracy zapisane w HiraHR                                                |
| `dni-ewidencji-czasu`         | dni z miesięcy zapisanych w ewidencji czasu pracy HiraHR                                                      |
| `narzuty-pracodawcy`          | narzuty w procentach, którymi HiraHR liczy szacunkowy koszt pracy                                             |
| `jednostki-kosztow`           | jednostka kosztów osób należących do kilku jednostek                                                          |
| `projekty-kivotasks`          | nazwy projektów z KivoTasks używane przy kosztach pracy                                                       |
| `czas-na-projektach`          | minuty osób na projektach KivoTasks w miesiącu                                                                |
| `przekazane-koszty-pracy`     | miesiące przekazane do FynraFinance: wersja, liczba osób, kto i kiedy (bez kwot)                              |
| `dostep-do-danych-wrazliwych` | dziennik odczytów i zmian danych wrażliwych (kto, czyje dane, które pola i kiedy)                             |
| `dostep-do-dokumentow`        | dziennik operacji na dokumentach akt osobowych                                                                |

Każda tabela jest w CSV i JSON. Odszyfrowane pliki trafiają do folderu `dokumenty/<część>/<osoba>-<id pracownika skrócone do 8 znaków>/<nazwa pliku>`, gdzie `<część>` to `A`, `B`, `C`, `D`, `E` albo `dodatkowe`. Plik, którego obiektu nie ma w magazynie S3, nie zatrzymuje eksportu: wiersz zostaje w tabeli z `fileIncluded: false`. Inny błąd magazynu przerywa próbę, żeby pętla ją ponowiła.

Imiona i nazwiska pochodzą z katalogu Core. Gdy firma nie ma już dostępu do HiraHR (403 lub 404 z Core), zostają same identyfikatory, które łączą się z częścią Core. Zatrzymane akta i dokumenty osób, których dane usunięto w Core, ale prawo każe je jeszcze przechowywać, są częścią danych firmy i eksportują się tak samo, z zamaskowaną nazwą z Core (np. `Usunięta osoba #1`).

## Czego nie eksportujemy i dlaczego

| Model                    | Powód                                                                            |
| ------------------------ | -------------------------------------------------------------------------------- |
| `Session`                | sesje i zaszyfrowane tokeny                                                      |
| `EventFeedCursor`        | stan techniczny odbioru zdarzeń                                                  |
| `ProcessedEvent`         | stan techniczny odbioru zdarzeń                                                  |
| `CoreEmployeeSync`       | kolejka techniczna synchronizacji kadr z Core                                    |
| `EmploymentAnnouncement` | stan techniczny ogłaszania początku i końca zatrudnienia do Core (wynika z umów) |
| `DocumentOrganization`   | lista techniczna firm do przeliczania zużycia miejsca na pliki                   |
| `PersonRemoval`          | stan zleceń usunięcia danych, które eksportuje Core                              |
| `PersonRemovalFile`      | kolejka techniczna plików do usunięcia z magazynu po usunięciu danych osoby      |
| `CompanyRemoval`         | znacznik firmy, której dane już usunięto                                         |
| `OutboxEvent`            | kolejka techniczna zdarzeń wysyłanych do Core                                    |

Zaszyfrowane kolumny (`peselEncrypted`, `bankAccountEncrypted`, `idDocumentEncrypted`, `salaryEncrypted`), `storageKey` oraz `encryptionKeyId` nigdy nie trafiają do archiwum.

## Bezpieczeństwo

- Odszyfrowane wartości pól wrażliwych i zawartość plików trafiają wyłącznie do archiwum budowanego przez `writeExport`. Nie przechodzą przez logi, komunikaty błędów ani metadane.
- Moduł eksportu nie używa funkcji `decryptField` i `decryptBytes`, bo zapisują one w logu powód błędu (który może zawierać identyfikator klucza z szyfrogramu). Używa bezpośrednio `parseKeyring`, `decryptWith` i `decryptBytesWith`, a każdy błąd zamienia w `DataExportError` podający wyłącznie nazwę tabeli i identyfikator wiersza, bez przyczyny (`cause`), bez jawnej wartości i bez szyfrogramu.
- Przy błędzie magazynu innym niż brak obiektu (404) próba kończy się błędem podającym wyłącznie tabelę `employee_documents` i identyfikator wiersza, bez klucza magazynu i nazwy pliku.
- Zlecenie eksportu i każde pobranie archiwum są już zapisane w dzienniku audytu MonoriseCore, dlatego eksport nie dopisuje osobnych wpisów dla każdej osoby do `sensitive_access_log` ani `document_access_log`.
- Plik `README.txt` w archiwum bierze opisy z definicji tabel i folderu. Przy `dane-pracownikow`, `umowy`, `dokumenty` oraz folderze `dokumenty` zaznacza, że zawierają dane wrażliwe i należy je bezpiecznie przechowywać.

## Zasady

- Dane czyta tylko `withCompanyExport` z `@hirahr/db`: transakcja tylko do odczytu (`SET TRANSACTION READ ONLY`), zakres jednej firmy bez konta osoby, strony po 500 wierszy z kursorem (nigdy `skip`).
- Nową tabelę w bazie dopisz do `writeCompanyTables` i `EXPORTED_MODELS` albo do `NOT_EXPORTED_MODELS` z powodem w `apps/web/src/server/data-export-tables.ts`. Kompletność sprawdza test porównujący obie listy z `Prisma.ModelName`.

Testy: `apps/web/test/data-exports.test.ts` (jednostkowe bez bazy) i `apps/web/test/data-exports-db.test.ts` (PostgreSQL i atrapa Core).
