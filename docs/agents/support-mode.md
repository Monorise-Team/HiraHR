# Tryb wsparcia (K-24, ADR-0119)

Operator Monorise ogląda dane firmy za zgodą Ownera, tylko do odczytu i do końca zgody. Przykład: Anna z Acme zgłasza, że umowa Jana ma złe stanowisko, i daje dostęp na 48 godzin. Operator otwiera HiraHR Acme i ogląda umowę Jana, a Acme widzi w dzienniku, co obejrzał. Prywatnych danych Jana operator nie widzi.

Zasad logowania, odczytu i dziennika pilnuje opcja `support` w `createWebAuth` (`apps/web/src/server/auth.ts`). Opisuje je README paczki `@monorise-team/auth`.

## Kto to jest

- `requireUser` zwraca wtedy `caller.support` (`{ grantId, operatorId, expiresAt }`) i `caller.readOnly = true`.
- `accountId` i `employeeId` to identyfikator wejścia, a nie osoba z firmy. Nie zapisuj ich i nie szukaj po nich w katalogu.
- Core API nie przyjmuje tokenu operatora. Dane z Core pobieraj klientem maszynowym (`getMachineCoreClient`), tak jak `getSupportProfile` w `core.ts` i `listUnits` w `core-directory.ts`.

## Co widzi

- Jedno uprawnienie z `support: true` w `packages/contracts/src/permissions.ts`: `employees.read`, w zakresie całej firmy.
- Tylko trasy z `SUPPORT_ROUTES` w `routes.ts`: lista osób, karta osoby, jej miesiące czasu pracy, stanowiska i jednostki. Zamknięte są dane wrażliwe, urlopy, dokumenty i zestawienia firmy.
- W karcie osoby `privateDataHidden` to `true`. Dane osobowe, notatki umów oraz informacja, czy wpisano pensję, PESEL, rachunek i dokument, są puste. `buildCard` w ogóle nie czyta wtedy kartoteki `employee_profiles`.
- W miesiącu pracy widać nieobecność, ale nie jej rodzaj.

Nie oznaczaj `support: true` uprawnienia, które odsłania dane wrażliwe, urlopy albo dokumenty. Gdy do karty osoby dochodzi pole z prywatnymi danymi, ukryj je tak samo i dopisz do `PRIVATE` w `support-mode-db.test.ts`.

## Czego pilnuje baza

`withUser` z `actor.readOnly` zaczyna transakcję od `SET TRANSACTION READ ONLY`. Zapis przy okazji odczytu kończy się błędem. Nowa funkcja z `Actor` musi robić to samo.

## Nowa trasa

- Inaczej niż w TimoTime i KivoTasks nowy `GET` jest dla operatora zamknięty (403), dopóki nie dopiszesz go do `SUPPORT_ROUTES`. Dopisuj tylko widok bez danych wrażliwych, urlopów i dokumentów.
- `summary` trasy jest nazwą widoku w dzienniku firmy.
- `support-mode-db.test.ts` otwiera każdą dozwoloną trasę na prawdziwych danych, a na zamkniętych oczekuje 403 bez wpisu w dzienniku.

## Ekran

`GET /api/v1/me` zwraca `support.expiresAt`, a `HiraHRShell` pokazuje `SupportBanner`.

- Ukryte są „Mój profil”, „Urlopy”, „Przełącz konto” i przełącznik aplikacji. Pozostałe adresy prowadzą do „Ludzi” (`supportView`).
- Karta osoby pokazuje zdanie o ukrytych danych zamiast danych osobowych, a sekcji urlopów i dokumentów nie ma.
- Co minutę i po powrocie do okna aplikacja sprawdza sesję. Po jej końcu operator widzi „Tryb wsparcia się skończył” zamiast ekranu logowania.
