# Koszty pracy dla FynraFinance (K-19, ADR-0128)

HiraHR liczy szacunkowy koszt pracy i po kliknięciu przekazuje FynraFinance sumy na jednostki i projekty. Koszt pojedynczej osoby zostaje w HiraHR i nigdzie się nie zapisuje.

Przykład: w październiku nad projektem „Nowy magazyn” pracowała Anna (8 000 zł, 80 ze 160 godzin), Jan (12 000 zł, 40 ze 160) i Piotr (7 200 zł, 20 ze 160). Księgowa Ewa klika „Przekaż do FynraFinance”, a FynraFinance dostaje jedną kwotę: 7 900 zł i 140 godzin trzech osób.

## Odbiór z KivoTasks (`src/server/labor-cost-events.ts`)

- `kivotasks.project.changed`: zostaje tylko nazwa projektu (`kivotasks_projects`).
- `kivotasks.time_log.project_month_changed`: minuty osoby na projektach w miesiącu i na zadaniach bez projektu (`employee_project_months`). Nowsze zdarzenie zastępuje cały miesiąc.
- Warunek na `resource_version` jest częścią `INSERT … ON CONFLICT DO UPDATE`, więc spóźnione starsze zdarzenie niczego nie zmieni. Zdarzenie z niezgodnym `resourceId` pomijamy z ostrzeżeniem.
- Miesiąca osoby, której dane usunięto, nie zapisujemy (`getPersonRemovalStatus`).

## Koszt osoby (`src/server/labor-cost-calc.ts`, bez bazy i Core)

- **Pensja miesięczna:** kwota razy udział dni umowy w miesiącu. **Stawka godzinowa:** kwota razy godziny z miesiąca zatwierdzonego w TimoTime w dniach umowy. Do tego narzut dla rodzaju umowy. B2B nie jest kosztem pracy.
- **Czas pracy:** z zatwierdzonego miesiąca, a bez niego norma z wymiaru pracy i kalendarza firmy. Przy pensji miesięcznej dzień nieobecności liczy się normą, bo firma płaci też za urlop. Gdy na zadaniach jest więcej minut niż czasu pracy, dzielimy przez minuty z zadań.
- **Podział na projekty:** udział minut projektu w czasie pracy, reszta to „Poza projektami”. Grosze rozdziela `splitAmount`, więc suma zawsze się zgadza.
- **Braki** (`LaborCostMissingReason`) wykluczają całą osobę, bo częściowa kwota wyglądałaby jak pełna:

| Powód                   | Kiedy                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `NO_CONTRACT`           | osoba aktywna w Core bez umowy albo z samymi umowami zakończonymi przed tym miesiącem |
| `NO_SALARY`             | umowa w tym miesiącu nie ma wynagrodzenia                                             |
| `FOREIGN_CURRENCY`      | wynagrodzenie w innej walucie niż PLN                                                 |
| `OVERLAPPING_CONTRACTS` | umowa godzinowa nakłada się z inną, więc nie wiadomo, której dotyczą godziny          |
| `NO_APPROVED_MONTH`     | stawka godzinowa bez miesiąca zatwierdzonego w TimoTime                               |

- Umowy osoby, której dane usunięto (`person_removals`), kończą się dla kosztów najpóźniej w dniu usunięcia. Zostają w aktach bez zmian i nikt nie dopisze im daty końca, więc umowa na czas nieokreślony liczyłaby się bez końca.
- Osoba z samym B2B, z umową dopiero w przyszłości albo z zerowym kosztem nie jest liczona ani wymieniana w brakach.

## Najmniejsza grupa to trzy osoby

Żadna kwota poza widokiem pojedynczych osób nie obejmuje mniej niż trzech osób (`HIRAHR_LABOR_COST_MIN_PEOPLE` z `@monorise-team/events`):

- **Jednostki (`groupByUnit`):** od dołu drzewa. Za mała jednostka dołącza najmniejszą spośród swoich podległych, a gdy takiej nie ma, sama przechodzi do nadrzędnej („w tym mniejsze zespoły”).
- **Projekty (`groupByProject`):** małe projekty idą do „Inne projekty”. Gdy ta pozycja ma mniej niż trzy osoby, dołącza do niej następny najmniejszy projekt, a gdy nadal jest za mała, trafia do „Poza projektami”. Za małe „Poza projektami” rośnie tak samo.
- Koszt ma mniej niż trzy osoby w całej firmie: sum nie ma (`sums: null`), a przekazanie daje `422`.

Bez tych zasad pensję dałoby się wyliczyć przez odejmowanie. Zmianę grupowania sprawdź na obu tabelach naraz, bo obie sumują się do tej samej kwoty firmy.

## Dostęp (`src/server/labor-cost-service.ts`)

- **Wszystkie trasy:** `hirahr.labor_costs.manage` tylko w zakresie całej firmy (`HIRAHR_ORGANIZATION_ONLY_PERMISSIONS`, `mfa: true`, rola „Kadry”), w interfejsie możliwość `manageLaborCosts`.
- **Koszt pojedynczych osób:** dodatkowo `hirahr.sensitive.read`. Każda pokazana osoba dostaje wpis w `sensitive_access_log`, zanim oddamy odpowiedź.
- **Zmiana narzutów i jednostki kosztów** też wymaga `hirahr.sensitive.read`: z różnicy sum przed zmianą i po niej dałoby się wyliczyć cudzą pensję.
- **Tryb wsparcia:** żadna z tras nie jest w `SUPPORT_ROUTES` i żadna nie może tam trafić.

## Jednostka kosztów

Osoba z jedną jednostką w Core trafia do niej, a bez jednostki do pozycji „Cała firma, bez jednostki”. Przy kilku jednostkach kadry wybierają jednostkę kosztów (`employee_cost_units`). Do tego czasu, albo gdy osoba wyszła z wybranej jednostki, jej koszt jest na poziomie firmy, a osoba na liście „Osoby w kilku jednostkach”. Liczy się dzisiejsza struktura firmy, także przy starszych miesiącach.

## Przekazanie miesiąca

1. Ekran odsyła `fingerprint` sum, które pokazuje. Inny niż dzisiejszy daje `409`, więc nikt nie przekaże innych kwot, niż widzi.
2. Wpis `hirahr.labor_costs.published` w dzienniku firmy (kto, miesiąc, liczba osób i braków, bez kwot). Bez niego nic nie wychodzi (`503`).
3. W jednej transakcji rośnie `revision` w `labor_cost_publications`, a do outboxa trafiają części `hirahr.labor_cost.month_published`, skierowane tylko do FynraFinance (`recipients` w definicji zdarzenia). `resourceVersion` to `revision`.

Przekazać można tylko miesiąc, który się skończył. Zmiana umowy, godzin albo narzutów daje potem „Dane zmieniły się od przekazania”; nic nie wychodzi samo. Core dostarcza zdarzenie tylko firmie z włączoną FynraFinance, więc po późniejszym włączeniu trzeba przekazać miesiąc jeszcze raz.

## Ekrany

- **„Koszty pracy”** (`components/LaborCostsView.tsx`, `#koszty-pracy/<RRRR-MM>`, skrót `g k`): suma i przekazanie, braki, osoby w kilku jednostkach, jednostki, projekty oraz koszt pojedynczych osób dopiero po kliknięciu „Pokaż”. Bez miesiąca w adresie otwiera ostatni zakończony.
- **„Ustawienia” → „Koszty pracy”** (`components/LaborCostSettingsSection.tsx`, `#ustawienia/koszty-pracy`): trzy narzuty w procentach. HiraHR nie podpowiada liczb, a bez procentu ekran pokazuje „Bez narzutów pracodawcy”.
- Teksty i formaty: `labor-cost-ui.ts`.

## Trasy

| Metoda i ścieżka                                  | Kto                                     | Opis                                         |
| ------------------------------------------------- | --------------------------------------- | -------------------------------------------- |
| `GET /api/v1/labor-costs/{month}`                 | `labor_costs.manage`                    | sumy, braki, osoby w kilku jednostkach       |
| `GET /api/v1/labor-costs/{month}/people`          | `labor_costs.manage` i `sensitive.read` | koszt pojedynczych osób z wpisem w dzienniku |
| `POST /api/v1/labor-costs/{month}/publications`   | `labor_costs.manage`                    | przekazanie sum do FynraFinance              |
| `GET /api/v1/labor-costs/settings`                | `labor_costs.manage`                    | narzuty                                      |
| `PUT /api/v1/labor-costs/settings`                | `labor_costs.manage` i `sensitive.read` | zmiana narzutów, `null` czyści procent       |
| `PUT /api/v1/labor-costs/cost-units/{employeeId}` | `labor_costs.manage` i `sensitive.read` | jednostka kosztów, `null` cofa wybór         |

Testy: `apps/web/test/labor-cost-calc.test.ts` i `labor-cost-ui.test.ts` (bez bazy), `apps/web/test/labor-costs-api.test.ts` i `packages/db/test/rls.test.ts` (potrzebują lokalnego PostgreSQL).
