# Raporty kadrowe

Widok „Raporty” pokazuje roczne liczby zatrudnienia, przyjęć, odejść, rotacji, rodzajów umów, jednostek i nieobecności w zasięgu uprawnień zalogowanej osoby. Odpowiedź API zawiera wyłącznie liczby zbiorcze, bez imion, nazwisk i identyfikatorów pracowników.

Przykład w firmie Acme: Ewa z kadr ma uprawnienia w całej firmie i widzi pełny raport razem z rozbiciem dni nieobecności na rodzaje (w tym zwolnienia lekarskie). Jan, kierownik Magazynu, widzi wyłącznie liczby swojego zespołu i łączną liczbę dni nieobecności, bez informacji o rodzajach.

## Co i jak jest liczone (`src/server/workforce-report-calc.ts`)

- **Zatrudnienie:** wszystkie rodzaje umów łączone przez `groupContractsIntoEmployments` (przerwa do 14 dni kalendarzowych to jedno zatrudnienie). `lastDay` jest włącznie, a przerwa wewnątrz jednego zatrudnienia nadal liczy się jako zatrudnienie.
- **Okres i `asOf`:** dla minionego roku 12 miesięcy i stan na 31 grudnia; dla bieżącego roku miesiące do bieżącego i stan na dzisiejszy dzień w Polsce (`todayInPoland`). Umowy zaczynające się albo kończące po `asOf` nie wchodzą do raportu.
- **Rotacja:** odejścia w roku podzielone przez średni stan zatrudnienia (`months[].headcount`), jako procent z jednym miejscem po przecinku; gdy średnia wynosi `0`, pole ma wartość `null`.
- **Rodzaje umów (`byContractType`):** umowa obejmująca dzień `asOf` (przy kilku ta z najpóźniejszą datą początku); w przerwie wewnątrz zatrudnienia najnowsza wcześniejsza umowa.
- **Jednostki (`byUnit`):** dzisiejsze jednostki z katalogu Core (HiraHR nie trzyma historii jednostek). Osoba w dwóch jednostkach liczy się w obu. Przy filtrze jednostki albo ograniczonym zakresie jednostek zwracane są tylko jednostki z tego zakresu.
- **Osoby bez umowy (`withoutContract`):** aktywne osoby w zasięgu bez żadnej umowy w HiraHR.
- **Osoby z usuniętymi danymi (ADR-0120):** ich umowy kończą się w raporcie najpóźniej w dniu usunięcia (`effectiveContractEndDate` i `loadPersonRemovalDates`). W zakresie całej firmy bez filtra jednostki są wliczane, a w ograniczonym zakresie wypadają, bo nie mają jednostek.
- **Nieobecności:** zatwierdzone wnioski nachodzące na rok do `asOf`. Wniosek w jednym miesiącu (nie później niż `asOf`) używa zapisanego `workingDays`, a przekraczający miesiąc, początek roku albo `asOf` jest dzielony przez `countWorkingDays` z wymiarem pracy z Core i kalendarzem dni wolnych firmy (`requireCompanyDaysOff`, pobieranym tylko wtedy, gdy co najmniej jeden wniosek wymaga podziału).

## Kto co widzi (`src/server/workforce-report-service.ts`)

- Wymaga dostępu do produktu i `hirahr.employees.read` (bez tego `403 PERMISSION_DENIED`). Zakres działa tak jak w `listPeople`, a własna kartoteka nigdy nie poszerza zakresu.
- `absenceDays` są zwracane tylko przy `hirahr.leave.approve` albo `hirahr.leave.manage` i tylko dla osób z `leaveAccessFor(...).canView` (bez skrótu `self`). W pozostałych przypadkach pola nieobecności mają wartość `null`.
- `absenceDaysByType` są zwracane wyłącznie przy `hirahr.leave.manage` w zakresie całej firmy, bo rodzaje obejmują zwolnienie lekarskie (`SICK`). Inni dostają `null` i żadnej informacji, że istnieją ukryte rodzaje.
- Tryb wsparcia (ADR-0119): trasa nie należy do `SUPPORT_ROUTES`, więc operator dostaje `403` i nie widzi widoku „Raporty”.

## Trasa i ekran

| Metoda i ścieżka                                 | Kto              | Opis                                      |
| ------------------------------------------------ | ---------------- | ----------------------------------------- |
| `GET /api/v1/reports/workforce?year=RRRR&unitId` | `employees.read` | Roczne liczby zatrudnienia i nieobecności |

- Ekran: `components/ReportsView.tsx` (`#raporty/<rok>`, bez roku bieżący, skrót `g r`), widoczny przy `employees.read` poza trybem wsparcia.
- Testy: `apps/web/test/workforce-report-calc.test.ts`, `apps/web/test/reports-ui.test.ts`, `apps/web/test/app-views.test.ts` (bez bazy) oraz `apps/web/test/workforce-reports-api.test.ts` (wymaga lokalnego PostgreSQL).
