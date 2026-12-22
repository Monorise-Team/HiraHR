# Ewidencja czasu pracy z TimoTime (K-11, ADR-0122)

HiraHR przyjmuje miesiące zatwierdzone w TimoTime i trzyma je jako ewidencję czasu pracy. Niczego tu nie liczy: dni i sumy przychodzą gotowe, a HiraHR dokłada rodzaj nieobecności z własnych wniosków.

Przykład: Jan zatwierdza w TimoTime październik Anny. Kadry widzą go w HiraHR, pobierają CSV dla biura rachunkowego i widzą, kto jeszcze czeka.

## Odbiór zdarzeń (`src/server/timesheet-events.ts`)

- `timotime.timesheet.approved` zapisuje miesiąc w całości, `timotime.timesheet.reopened` oznacza go jako `REOPENED`. Wywołuje je `event-feed.ts` w transakcji, która oznacza zdarzenie jako przetworzone.
- **Wersja:** `resource_version` rośnie w obu typach zdarzeń i leży w wierszu miesiąca. Warunek na wersję jest częścią `INSERT … ON CONFLICT DO UPDATE`, więc spóźnione starsze zdarzenie niczego nie zmieni.
- **Po ponownym otwarciu** dni i sumy zostają do wglądu, ale już nie obowiązują: zestawienie firmy pokazuje osobę jako czekającą. Liczby z innego zatwierdzenia niż otwierane znikają.
- Zdarzenie z niezgodnym `resourceId` pomijamy z ostrzeżeniem, żeby nie zatrzymało kanału innych firm.
- Kanał Core dostarcza zdarzenia od chwili, gdy firma ma HiraHR. Miesiące zatwierdzone wcześniej trafią tu po ponownym otwarciu i zatwierdzeniu.

## Dostęp (`src/server/timesheet-service.ts`)

- **Miesiące osoby:** ona sama i `hirahr.employees.read` obejmujące osobę, czyli te same zasady co kartoteka (`loadPersonContext`). Poza zasięgiem `404`.
- **Rodzaj nieobecności:** kto widzi wnioski osoby (`leaveAccessFor`), a zwolnienie lekarskie tylko sama osoba i `leave.manage` w zakresie całej firmy. Pozostali dostają `absent: true` i `absenceType: null`.
- **Zestawienie firmy i CSV:** `hirahr.timesheets.export` tylko w zakresie całej firmy (`HIRAHR_ORGANIZATION_ONLY_PERMISSIONS`, `mfa: true`), w interfejsie możliwość `exportTimesheets`.
- **Zapis:** tylko odbiór zdarzeń. Polityki RLS wymagają kontekstu firmy bez osoby, a rola aplikacji nie ma `DELETE`.

## Zestawienie miesiąca

- Tylko miesiące, które się skończyły (według polskiego dnia).
- **Kto czeka na zatwierdzenie:** osoba z umową o pracę obejmującą choć jeden dzień miesiąca, osoba aktywna bez żadnej umowy w HiraHR (nie wiemy, od kiedy pracuje) i każda osoba z miesiącem otwartym ponownie. Sama umowa cywilnoprawna nie wymaga ewidencji.
- **CSV** ma format dla polskiego Excela (`csv.ts`: UTF-8 z BOM, średnik, minuty, ochrona przed formułą). `SUMMARY` zawiera też czekających, bez liczb, a `DAYS` to dni zatwierdzonych osób z rodzajem nieobecności.
- **Dziennik firmy:** pobranie zapisuje w Core `hirahr.timesheets.exported` (miesiąc, rodzaj pliku, liczba osób). Wpis powstaje przed wydaniem pliku, a bez niego odpowiedź to `503` (`audit-log.ts`).

## Ekrany

- **Karta osoby i „Mój profil”** (`components/TimesheetsSection.tsx`): miesiące z sumami, a po rozwinięciu dni. Sekcja znika, gdy nie ma żadnego miesiąca albo wglądu. Miesiąc otwarty ponownie nie pokazuje starych sum w skrócie, dopiero po rozwinięciu z dopiskiem, że już nie obowiązują.
- **„Czas pracy”** (`components/TimesheetsView.tsx`, `#czas-pracy/<RRRR-MM>`, skrót `g c`): tylko z możliwością `exportTimesheets`. Bez miesiąca w adresie otwiera ostatni zakończony (`lastEndedMonth` w `timesheet-ui.ts`).
- **CSV** pobiera `client.timesheets.downloadCsv`, a nie zwykły link, żeby odmowa (`503` bez wpisu w dzienniku) pokazała powód zamiast zepsutego pliku.

## Trasy

| Metoda i ścieżka                                       | Kto                              | Opis                                          |
| ------------------------------------------------------ | -------------------------------- | --------------------------------------------- |
| `GET /api/v1/people/{employeeId}/timesheets`           | osoba, `employees.read`          | miesiące z sumami, od najnowszego, z kursorem |
| `GET /api/v1/people/{employeeId}/timesheets/{month}`   | osoba, `employees.read`          | jeden miesiąc dzień po dniu                   |
| `GET /api/v1/timesheets/{month}`                       | `timesheets.export` (cała firma) | osoby zatwierdzone i czekające                |
| `GET /api/v1/timesheets/{month}/csv?rows=SUMMARY/DAYS` | `timesheets.export` (cała firma) | plik CSV i wpis w dzienniku firmy             |

Testy: `apps/web/test/timesheets-api.test.ts`, `apps/web/test/timesheet-ui.test.ts` i `packages/db/test/rls.test.ts` (potrzebują lokalnego PostgreSQL).
