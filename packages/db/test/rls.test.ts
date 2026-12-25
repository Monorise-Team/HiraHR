import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, uuidv7, withOrganizationSystem, withOutboxWorker, withUser, type Actor } from "../src/index.js";

// Rola aplikacji (hira_hr_app): RLS obowiązuje ją zawsze. Lokalnie: pnpm db:up && pnpm db:migrate.
const url =
  process.env.HIRAHR_TEST_APP_DATABASE_URL ?? "postgresql://hira_hr_app:hira_hr_app@localhost:5437/hira_hr_test";
// Jedno połączenie w puli pozwala użyć tabeli tymczasowej z wymuszonym RLS do sprawdzenia funkcji pomocniczych w etapie 0.
const db = createDb(url, { max: 1 });

const acme = uuidv7();
const globex = uuidv7();
const anna: Actor = { organizationId: acme, accountId: uuidv7() };
const bartek: Actor = { organizationId: acme, accountId: uuidv7() };
const celina: Actor = { organizationId: globex, accountId: uuidv7() };

beforeAll(async () => {
  await db.$executeRawUnsafe(`
    CREATE TEMP TABLE rls_stage0_probe (
      id UUID PRIMARY KEY,
      organization_id UUID NOT NULL,
      account_id UUID NOT NULL,
      label TEXT NOT NULL
    )
  `);
  await db.$executeRawUnsafe(`ALTER TABLE rls_stage0_probe ENABLE ROW LEVEL SECURITY`);
  await db.$executeRawUnsafe(`ALTER TABLE rls_stage0_probe FORCE ROW LEVEL SECURITY`);
  await db.$executeRawUnsafe(`
    CREATE POLICY owner_isolation ON rls_stage0_probe
      USING (
        organization_id = "public"."current_organization_id"()
        AND account_id = "public"."current_account_id"()
      )
      WITH CHECK (
        organization_id = "public"."current_organization_id"()
        AND account_id = "public"."current_account_id"()
      )
  `);
});

afterAll(async () => {
  await db.$executeRawUnsafe(`DROP TABLE IF EXISTS rls_stage0_probe`);
  await db.session.deleteMany({ where: { organizationId: { in: [acme, globex] } } });
  await db.processedEvent.deleteMany({ where: { consumer: "hirahr-rls-test" } });
  await db.eventFeedCursor.deleteMany({ where: { id: "core-rls-test" } });
  await db.$disconnect();
});

describe("RLS i uprawnienia roli aplikacji hira_hr_app (etap 0)", () => {
  it("rola hira_hr_app nie jest superużytkownikiem i nie ma BYPASSRLS", async () => {
    const rows = await db.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
  });

  it("withUser ustawia current_organization_id() i current_account_id() wyłącznie na czas transakcji", async () => {
    const inside = await withUser(
      db,
      anna,
      (tx) =>
        tx.$queryRaw<{ organizationId: string | null; accountId: string | null }[]>`
        SELECT "public"."current_organization_id"()::text AS "organizationId",
               "public"."current_account_id"()::text AS "accountId"
      `,
    );
    expect(inside).toEqual([{ organizationId: anna.organizationId, accountId: anna.accountId }]);

    // Po zakończeniu transakcji zmienne znikają i nie przeciekają na kolejne zapytania z puli
    const outside = await db.$queryRaw<{ organizationId: string | null; accountId: string | null }[]>`
      SELECT "public"."current_organization_id"()::text AS "organizationId",
             "public"."current_account_id"()::text AS "accountId"
    `;
    expect(outside).toEqual([{ organizationId: null, accountId: null }]);
  });

  it("withUser z `readOnly` (tryb wsparcia, ADR-0119) czyta, ale niczego nie zapisze", async () => {
    const operator: Actor = { organizationId: acme, accountId: uuidv7(), readOnly: true };
    const data = { id: uuidv7(), organizationId: acme, name: "Wsparcie" };
    await expect(withUser(db, operator, (tx) => tx.position.count())).resolves.toBeGreaterThanOrEqual(0);
    await expect(withUser(db, operator, (tx) => tx.position.create({ data }))).rejects.toThrow(/read-only transaction/);
    await expect(
      withUser(db, operator, async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ WRITE`;
        return tx.position.create({ data });
      }),
    ).rejects.toThrow();
  });

  it("odrzuca niepoprawny UUID w withUser przed wysłaniem zapytania do bazy", async () => {
    await expect(
      withUser(db, { organizationId: "nie-uuid", accountId: anna.accountId }, async () => true),
    ).rejects.toThrow(/UUID/);
    await expect(
      withUser(db, { organizationId: anna.organizationId, accountId: "nie-uuid" }, async () => true),
    ).rejects.toThrow(/UUID/);
  });

  it("polityka RLS oparta na funkcjach pomocniczych izoluje odczyt i zapis między firmami i kontami", async () => {
    const annaRowId = uuidv7();
    await withUser(
      db,
      anna,
      (tx) =>
        tx.$executeRaw`
        INSERT INTO rls_stage0_probe (id, organization_id, account_id, label)
        VALUES (${annaRowId}::uuid, ${anna.organizationId}::uuid, ${anna.accountId}::uuid, 'wpis-anny')
      `,
    );

    const annaVisible = await withUser(
      db,
      anna,
      (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM rls_stage0_probe`,
    );
    expect(annaVisible).toEqual([{ id: annaRowId }]);

    // Inna osoba z tej samej firmy, osoba z innej firmy i zapytanie bez withUser nie widzą wiersza
    expect(
      await withUser(db, bartek, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM rls_stage0_probe`),
    ).toEqual([]);
    expect(
      await withUser(db, celina, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM rls_stage0_probe`),
    ).toEqual([]);
    expect(await db.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM rls_stage0_probe`).toEqual([]);

    // Nie da się zapisać wiersza z cudzym organization_id albo account_id
    await expect(
      withUser(
        db,
        anna,
        (tx) =>
          tx.$executeRaw`
          INSERT INTO rls_stage0_probe (id, organization_id, account_id, label)
          VALUES (${uuidv7()}::uuid, ${celina.organizationId}::uuid, ${celina.accountId}::uuid, 'obcy')
        `,
      ),
    ).rejects.toThrow();

    await withUser(db, anna, (tx) => tx.$executeRaw`DELETE FROM rls_stage0_probe WHERE id = ${annaRowId}::uuid`);
  });

  it("sesje przeglądarki i tabele kanału zdarzeń są dostępne dla hira_hr_app bez ustawionej firmy", async () => {
    const sessionId = `skrot-${uuidv7()}`;
    await db.session.create({
      data: {
        id: sessionId,
        accountId: anna.accountId,
        organizationId: acme,
        expiresAt: new Date(Date.now() + 60_000),
        data: "x",
      },
    });
    expect((await db.session.findUnique({ where: { id: sessionId } }))?.accountId).toBe(anna.accountId);
    await db.session.delete({ where: { id: sessionId } });

    await db.eventFeedCursor.upsert({
      where: { id: "core-rls-test" },
      create: { id: "core-rls-test", sequence: "42" },
      update: { sequence: "42" },
    });
    expect((await db.eventFeedCursor.findUnique({ where: { id: "core-rls-test" } }))?.sequence).toBe("42");

    const eventId = uuidv7();
    await db.processedEvent.create({
      data: { consumer: "hirahr-rls-test", eventId, processedAt: new Date() },
    });
    expect(
      await db.processedEvent.findUnique({
        where: { consumer_eventId: { consumer: "hirahr-rls-test", eventId } },
      }),
    ).not.toBeNull();
  });

  it("rola aplikacji nie widzi historii migracji", async () => {
    await expect(db.$queryRaw`SELECT count(*) FROM public._prisma_migrations`).rejects.toThrow(/permission denied/);
  });
});

describe("RLS tabel kartoteki (etap 1, ADR-0104)", () => {
  const STAGE1_TABLES = ["positions", "employee_profiles", "employment_contracts", "sensitive_access_log"] as const;
  const annaEmployee = uuidv7();
  const celinaEmployee = uuidv7();

  it("wszystkie tabele kartoteki mają włączone i wymuszone RLS", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...STAGE1_TABLES]})
      ORDER BY relname
    `;
    expect(rows).toHaveLength(STAGE1_TABLES.length);
    for (const row of rows) {
      expect(row).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  it("izoluje kartoteki i umowy między firmami, a bez kontekstu nie zwraca nic", async () => {
    await withUser(db, anna, (tx) =>
      tx.employeeProfile.create({ data: { organizationId: acme, employeeId: annaEmployee, personalPhone: "+48 600" } }),
    );
    await withUser(db, celina, (tx) =>
      tx.employeeProfile.create({ data: { organizationId: globex, employeeId: celinaEmployee } }),
    );
    expect(await withUser(db, anna, (tx) => tx.employeeProfile.count())).toBe(1);
    expect(await withUser(db, celina, (tx) => tx.employeeProfile.count())).toBe(1);
    expect(await db.employeeProfile.count()).toBe(0);

    await expect(
      withUser(db, anna, (tx) => tx.employeeProfile.create({ data: { organizationId: globex, employeeId: uuidv7() } })),
    ).rejects.toThrow();

    // Umowa nie może wskazać stanowiska innej firmy (złożony klucz obcy)
    const globexPosition = await withUser(db, celina, (tx) =>
      tx.position.create({ data: { id: uuidv7(), organizationId: globex, name: "Księgowa" } }),
    );
    await expect(
      withUser(db, anna, (tx) =>
        tx.employmentContract.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            employeeId: annaEmployee,
            type: "INDEFINITE",
            startDate: new Date("2026-01-01"),
            fteNumerator: 1,
            fteDenominator: 1,
            positionId: globexPosition.id,
            createdByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it("odrzuca jawne wartości w polach szyfrowanych i niespójne umowy (CHECK)", async () => {
    await expect(
      withUser(db, anna, (tx) =>
        tx.employeeProfile.update({
          where: { organizationId_employeeId: { organizationId: acme, employeeId: annaEmployee } },
          data: { peselEncrypted: "90010112318" },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withUser(db, anna, (tx) =>
        tx.employmentContract.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            employeeId: annaEmployee,
            type: "MANDATE",
            startDate: new Date("2026-01-01"),
            fteNumerator: 1,
            fteDenominator: 2,
            createdByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it("dziennik dostępu jest tylko do dopisywania i zawsze w imieniu zalogowanej osoby", async () => {
    const entry = await withUser(db, anna, (tx) =>
      tx.sensitiveAccessLog.create({
        data: {
          id: uuidv7(),
          organizationId: acme,
          actorAccountId: anna.accountId,
          employeeId: annaEmployee,
          action: "READ",
          fields: ["pesel"],
        },
      }),
    );
    await expect(
      withUser(db, anna, (tx) =>
        tx.sensitiveAccessLog.update({ where: { id: entry.id }, data: { fields: ["salary"] } }),
      ),
    ).rejects.toThrow();
    // Usunąć wpis może tylko zlecenie usunięcia danych osoby (K-26)
    await withUser(db, anna, async (tx) => {
      expect((await tx.sensitiveAccessLog.deleteMany({ where: { id: entry.id } })).count).toBe(0);
      expect(await tx.sensitiveAccessLog.count({ where: { id: entry.id } })).toBe(1);
    });
    // Wpis w imieniu innej osoby odrzuca polityka RLS
    await expect(
      withUser(db, anna, (tx) =>
        tx.sensitiveAccessLog.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            actorAccountId: bartek.accountId,
            employeeId: annaEmployee,
            action: "READ",
            fields: ["pesel"],
          },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("RLS i ograniczenia tabel urlopów (etap 2, ADR-0104)", () => {
  const STAGE2_TABLES = ["leave_entitlements", "leave_requests"] as const;
  const annaEmployee = uuidv7();

  function leave(
    actor: Actor,
    data: {
      start: string;
      end: string;
      status?: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
      type?: "VACATION" | "SICK";
    },
  ) {
    const decided = data.status === "APPROVED" || data.status === "REJECTED";
    return withUser(db, actor, (tx) =>
      tx.leaveRequest.create({
        data: {
          id: uuidv7(),
          organizationId: actor.organizationId,
          employeeId: annaEmployee,
          type: data.type ?? "VACATION",
          startDate: new Date(data.start),
          endDate: new Date(data.end),
          workingDays: 1,
          status: data.status ?? "PENDING",
          requestedByAccountId: actor.accountId,
          ...(decided ? { decidedByAccountId: actor.accountId, decidedAt: new Date() } : {}),
        },
      }),
    );
  }

  it("obie tabele mają włączone i wymuszone RLS, a rola aplikacji nie może usuwać wierszy", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...STAGE2_TABLES]})
      ORDER BY relname
    `;
    expect(rows).toHaveLength(STAGE2_TABLES.length);
    for (const row of rows) expect(row).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });

    const privileges = await db.$queryRaw<{ table: string; canTruncate: boolean }[]>`
      SELECT relname AS "table",
             has_table_privilege(current_user, oid, 'TRUNCATE') AS "canTruncate"
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...STAGE2_TABLES]})
    `;
    for (const row of privileges) expect(row).toMatchObject({ canTruncate: false });
  });

  it("izoluje salda i wnioski między firmami, a bez kontekstu nie zwraca nic", async () => {
    await withUser(db, anna, (tx) =>
      tx.leaveEntitlement.create({
        data: {
          organizationId: acme,
          employeeId: annaEmployee,
          year: 2027,
          entitledDays: 26,
          updatedByAccountId: anna.accountId,
        },
      }),
    );
    await leave(anna, { start: "2027-02-01", end: "2027-02-05" });
    expect(await withUser(db, anna, (tx) => tx.leaveEntitlement.count())).toBe(1);
    expect(await withUser(db, anna, (tx) => tx.leaveRequest.count())).toBe(1);
    // Usunąć saldo i wniosek może tylko zlecenie usunięcia danych osoby (K-26)
    await withUser(db, anna, async (tx) => {
      expect((await tx.leaveEntitlement.deleteMany({ where: { employeeId: annaEmployee } })).count).toBe(0);
      expect((await tx.leaveRequest.deleteMany({ where: { employeeId: annaEmployee } })).count).toBe(0);
      expect(await tx.leaveEntitlement.count()).toBe(1);
      expect(await tx.leaveRequest.count()).toBe(1);
    });
    expect(await withUser(db, celina, (tx) => tx.leaveEntitlement.count())).toBe(0);
    expect(await withUser(db, celina, (tx) => tx.leaveRequest.count())).toBe(0);
    expect(await db.leaveRequest.count()).toBe(0);
    await expect(
      withUser(db, anna, (tx) =>
        tx.leaveEntitlement.create({
          data: {
            organizationId: globex,
            employeeId: annaEmployee,
            year: 2027,
            entitledDays: 20,
            updatedByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();
  });

  it("aktywne nieobecności jednej osoby nie mogą się nakładać, odrzucone i wycofane mogą", async () => {
    await leave(anna, { start: "2027-03-01", end: "2027-03-05", status: "APPROVED" });
    await expect(leave(anna, { start: "2027-03-05", end: "2027-03-08" })).rejects.toThrow(
      /23P01|no_overlap|exclusion/i,
    );
    await expect(
      leave(anna, { start: "2027-03-02", end: "2027-03-03", status: "APPROVED", type: "SICK" }),
    ).rejects.toThrow();
    await leave(anna, { start: "2027-03-02", end: "2027-03-03", status: "REJECTED" });
    await leave(anna, { start: "2027-03-04", end: "2027-03-04", status: "CANCELLED" });
    // Ta sama osoba w innej firmie to inny wiersz katalogu, więc ograniczenie jej nie dotyczy
    await leave(celina, { start: "2027-03-01", end: "2027-03-05" });
  });

  it("odrzuca urlop wypoczynkowy przez przełom roku i decyzję bez autora (CHECK)", async () => {
    await expect(leave(anna, { start: "2027-12-30", end: "2028-01-03" })).rejects.toThrow();
    await leave(anna, { start: "2027-12-30", end: "2028-01-03", type: "SICK", status: "APPROVED" });
    await expect(
      withUser(db, anna, (tx) =>
        tx.leaveRequest.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            employeeId: annaEmployee,
            type: "VACATION",
            startDate: new Date("2027-05-03"),
            endDate: new Date("2027-05-04"),
            workingDays: 1,
            status: "APPROVED",
            requestedByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withUser(db, anna, (tx) =>
        tx.leaveEntitlement.create({
          data: {
            organizationId: acme,
            employeeId: annaEmployee,
            year: 2028,
            baseDays: 24,
            entitledDays: 24,
            updatedByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("RLS i ograniczenia tabel akt osobowych (etap 3, ADR-0104)", () => {
  const STAGE3_TABLES = ["employee_documents", "document_access_log"] as const;
  const annaEmployee = uuidv7();
  const celinaEmployee = uuidv7();
  const sampleSha256 = "a".repeat(64);

  it("obie tabele mają włączone i wymuszone RLS, a dziennik dostępu nie pozwala na UPDATE ani DELETE", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...STAGE3_TABLES]})
      ORDER BY relname
    `;
    expect(rows).toHaveLength(STAGE3_TABLES.length);
    for (const row of rows) expect(row).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });

    const privileges = await db.$queryRaw<
      { table: string; canSelect: boolean; canInsert: boolean; canUpdate: boolean; canDelete: boolean }[]
    >`
      SELECT relname AS "table",
             has_table_privilege(current_user, oid, 'SELECT') AS "canSelect",
             has_table_privilege(current_user, oid, 'INSERT') AS "canInsert",
             has_table_privilege(current_user, oid, 'UPDATE') AS "canUpdate",
             has_table_privilege(current_user, oid, 'DELETE') AS "canDelete"
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...STAGE3_TABLES]})
      ORDER BY relname
    `;
    expect(privileges).toEqual([
      { table: "document_access_log", canSelect: true, canInsert: true, canUpdate: false, canDelete: true },
      { table: "employee_documents", canSelect: true, canInsert: true, canUpdate: true, canDelete: true },
    ]);
  });

  it("izoluje dokumenty i wpisy dziennika między firmami, a bez kontekstu nie zwraca nic", async () => {
    const annaDocId = uuidv7();
    const celinaDocId = uuidv7();
    await withUser(db, anna, (tx) =>
      tx.employeeDocument.create({
        data: {
          id: annaDocId,
          organizationId: acme,
          employeeId: annaEmployee,
          category: "B",
          title: "Umowa o pracę",
          fileName: "umowa.pdf",
          contentType: "application/pdf",
          sizeBytes: 128,
          sha256: sampleSha256,
          storageKey: `documents/${acme}/${annaEmployee}/${annaDocId}`,
          encryptionKeyId: "k1",
          visibleToEmployee: true,
          uploadedByAccountId: anna.accountId,
        },
      }),
    );
    await withUser(db, celina, (tx) =>
      tx.employeeDocument.create({
        data: {
          id: celinaDocId,
          organizationId: globex,
          employeeId: celinaEmployee,
          category: "B",
          title: "Umowa Globex",
          fileName: "umowa.pdf",
          contentType: "application/pdf",
          sizeBytes: 128,
          sha256: sampleSha256,
          storageKey: `documents/${globex}/${celinaEmployee}/${celinaDocId}`,
          encryptionKeyId: "k1",
          visibleToEmployee: false,
          uploadedByAccountId: celina.accountId,
        },
      }),
    );

    expect(await withUser(db, anna, (tx) => tx.employeeDocument.count())).toBe(1);
    expect(await withUser(db, celina, (tx) => tx.employeeDocument.count())).toBe(1);
    expect(await db.employeeDocument.count()).toBe(0);

    // Próba zapisu dokumentu dla innej firmy jest odrzucana przez RLS
    const foreignId = uuidv7();
    await expect(
      withUser(db, anna, (tx) =>
        tx.employeeDocument.create({
          data: {
            id: foreignId,
            organizationId: globex,
            employeeId: celinaEmployee,
            category: "A",
            title: "Obcy",
            fileName: "obcy.pdf",
            contentType: "application/pdf",
            sizeBytes: 64,
            sha256: sampleSha256,
            storageKey: `documents/${globex}/${celinaEmployee}/${foreignId}`,
            encryptionKeyId: "k1",
            uploadedByAccountId: anna.accountId,
          },
        }),
      ),
    ).rejects.toThrow();

    await withUser(db, anna, (tx) => tx.employeeDocument.delete({ where: { id: annaDocId } }));
    await withUser(db, celina, (tx) => tx.employeeDocument.delete({ where: { id: celinaDocId } }));
  });

  it("klucz pliku w magazynie musi wynikać z firmy, osoby i dokumentu w wierszu (CHECK)", async () => {
    const docId = uuidv7();
    const base = {
      id: docId,
      organizationId: acme,
      employeeId: annaEmployee,
      category: "B" as const,
      title: "Umowa",
      fileName: "umowa.pdf",
      contentType: "application/pdf",
      sizeBytes: 10,
      sha256: "a".repeat(64),
      encryptionKeyId: "k1",
      uploadedByAccountId: anna.accountId,
    };
    // Wskazanie obiektu innej osoby albo pustego tytułu odrzuca baza
    await expect(
      withUser(db, anna, (tx) =>
        tx.employeeDocument.create({ data: { ...base, storageKey: `documents/${acme}/${uuidv7()}/${docId}` } }),
      ),
    ).rejects.toThrow();
    await expect(
      withUser(db, anna, (tx) =>
        tx.employeeDocument.create({
          data: { ...base, title: "   ", storageKey: `documents/${acme}/${annaEmployee}/${docId}` },
        }),
      ),
    ).rejects.toThrow();
  });

  it("dziennik akt osobowych jest tylko do dopisywania i wymaga zalogowanego aktora", async () => {
    const docId = uuidv7();
    const entry = await withUser(db, anna, (tx) =>
      tx.documentAccessLog.create({
        data: {
          id: uuidv7(),
          organizationId: acme,
          actorAccountId: anna.accountId,
          employeeId: annaEmployee,
          documentId: docId,
          documentTitle: "Umowa o pracę",
          category: "B",
          action: "UPLOAD",
        },
      }),
    );

    expect(await withUser(db, anna, (tx) => tx.documentAccessLog.count({ where: { id: entry.id } }))).toBe(1);
    expect(await withUser(db, celina, (tx) => tx.documentAccessLog.count({ where: { id: entry.id } }))).toBe(0);
    expect(await db.documentAccessLog.count({ where: { id: entry.id } })).toBe(0);

    // Rola aplikacji nie może zmienić wpisu dziennika, a usunąć może go tylko zlecenie usunięcia danych osoby (K-26)
    await expect(
      withUser(db, anna, (tx) =>
        tx.documentAccessLog.update({ where: { id: entry.id }, data: { documentTitle: "Zmieniony" } }),
      ),
    ).rejects.toThrow();
    await withUser(db, anna, async (tx) => {
      expect((await tx.documentAccessLog.deleteMany({ where: { id: entry.id } })).count).toBe(0);
      expect(await tx.documentAccessLog.count({ where: { id: entry.id } })).toBe(1);
    });

    // Wpis w imieniu innej osoby odrzuca polityka RLS (actor_account_id = current_account_id())
    await expect(
      withUser(db, anna, (tx) =>
        tx.documentAccessLog.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            actorAccountId: bartek.accountId,
            employeeId: annaEmployee,
            documentId: docId,
            documentTitle: "Podszyty wpis",
            category: "B",
            action: "DOWNLOAD",
          },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("RLS i ograniczenia tabeli outboxu zdarzeń (integracja K-05, ADR-0045, ADR-0105)", () => {
  const OUTBOX_TABLES = ["outbox_events"] as const;
  const annaEmployee = uuidv7();
  const celinaEmployee = uuidv7();

  it("tabela outbox_events ma włączone i wymuszone RLS, a prawo DELETE ogranicza tryb usuwania firmy", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...OUTBOX_TABLES]})
    `;
    expect(rows).toEqual([{ relname: "outbox_events", relrowsecurity: true, relforcerowsecurity: true }]);

    const privileges = await db.$queryRaw<
      { table: string; canSelect: boolean; canInsert: boolean; canUpdate: boolean; canDelete: boolean }[]
    >`
      SELECT relname AS "table",
             has_table_privilege(current_user, oid, 'SELECT') AS "canSelect",
             has_table_privilege(current_user, oid, 'INSERT') AS "canInsert",
             has_table_privilege(current_user, oid, 'UPDATE') AS "canUpdate",
             has_table_privilege(current_user, oid, 'DELETE') AS "canDelete"
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY(${[...OUTBOX_TABLES]})
    `;
    expect(privileges).toEqual([
      { table: "outbox_events", canSelect: true, canInsert: true, canUpdate: true, canDelete: true },
    ]);
  });

  it("izoluje wiersze między firmami w withUser, a withOutboxWorker widzi i oznacza wysyłkę bez prawa do INSERT i zmiany koperty", async () => {
    const acmeEventId = uuidv7();
    const globexEventId = uuidv7();
    const absenceA = uuidv7();
    const absenceB = uuidv7();
    const now = new Date("2026-12-03T08:00:00.000Z");

    await withUser(db, anna, (tx) =>
      tx.outboxEvent.create({
        data: {
          id: acmeEventId,
          organizationId: acme,
          type: "hirahr.absence.approved",
          version: 1,
          resourceType: "absence",
          resourceId: absenceA,
          resourceVersion: 1,
          payload: { employeeId: annaEmployee, startDate: "2098-12-07", endDate: "2098-12-11" },
          occurredAt: now,
          nextAttemptAt: now,
        },
      }),
    );
    await withUser(db, celina, (tx) =>
      tx.outboxEvent.create({
        data: {
          id: globexEventId,
          organizationId: globex,
          type: "hirahr.absence.approved",
          version: 1,
          resourceType: "absence",
          resourceId: absenceB,
          resourceVersion: 1,
          payload: { employeeId: celinaEmployee, startDate: "2098-12-14", endDate: "2098-12-18" },
          occurredAt: now,
          nextAttemptAt: now,
        },
      }),
    );

    // W kontekście firmy widać wyłącznie własne wiersze, a bez kontekstu żadnego
    expect(
      await withUser(db, anna, (tx) => tx.outboxEvent.count({ where: { id: { in: [acmeEventId, globexEventId] } } })),
    ).toBe(1);
    expect(
      await withUser(db, celina, (tx) => tx.outboxEvent.count({ where: { id: { in: [acmeEventId, globexEventId] } } })),
    ).toBe(1);
    expect(await db.outboxEvent.count({ where: { id: { in: [acmeEventId, globexEventId] } } })).toBe(0);

    // Firma nie może zapisać zdarzenia dla innej firmy
    await expect(
      withUser(db, anna, (tx) =>
        tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            organizationId: globex,
            type: "hirahr.absence.approved",
            version: 1,
            resourceType: "absence",
            resourceId: uuidv7(),
            resourceVersion: 1,
            payload: { employeeId: celinaEmployee, startDate: "2098-12-20", endDate: "2098-12-21" },
            occurredAt: now,
            nextAttemptAt: now,
          },
        }),
      ),
    ).rejects.toThrow();

    // Proces wysyłający (withOutboxWorker) widzi oba wiersze i może oznaczyć wysyłkę, ale nie może dopisać nowego wiersza
    const workerSeen = await withOutboxWorker(db, (tx) =>
      tx.outboxEvent.findMany({
        where: { id: { in: [acmeEventId, globexEventId] } },
        orderBy: { id: "asc" },
      }),
    );
    expect(workerSeen).toHaveLength(2);

    const publishedAt = new Date("2026-12-03T08:00:05.000Z");
    await withOutboxWorker(db, (tx) =>
      tx.outboxEvent.updateMany({
        where: { id: { in: [acmeEventId, globexEventId] } },
        data: { publishedAt },
      }),
    );

    // Poza trybem usuwania firmy (K-26) ani osoba, ani proces wysyłający nie usuną zdarzenia z outboxu
    expect(await withUser(db, anna, (tx) => tx.outboxEvent.deleteMany({ where: { id: acmeEventId } }))).toEqual({
      count: 0,
    });
    expect(await withOutboxWorker(db, (tx) => tx.outboxEvent.deleteMany({ where: { id: acmeEventId } }))).toEqual({
      count: 0,
    });

    // Po zakończeniu withOutboxWorker kontekst nie przecieka na połączenie z puli
    expect(await db.outboxEvent.count({ where: { id: { in: [acmeEventId, globexEventId] } } })).toBe(0);

    await expect(
      withOutboxWorker(db, (tx) =>
        tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            type: "hirahr.absence.approved",
            version: 1,
            resourceType: "absence",
            resourceId: uuidv7(),
            resourceVersion: 1,
            payload: { employeeId: annaEmployee, startDate: "2098-12-22", endDate: "2098-12-23" },
            occurredAt: now,
            nextAttemptAt: now,
          },
        }),
      ),
    ).rejects.toThrow();

    // Trigger nie pozwala zmienić koperty zdarzenia, a CHECK blokuje obcy prefiks typu i duplikat wersji zasobu
    await expect(
      withOutboxWorker(db, (tx) =>
        tx.outboxEvent.update({
          where: { id: acmeEventId },
          data: { type: "hirahr.absence.cancelled" },
        }),
      ),
    ).rejects.toThrow(/niezmienna/);

    await expect(
      withUser(db, anna, (tx) =>
        tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            type: "other.absence.approved",
            version: 1,
            resourceType: "absence",
            resourceId: uuidv7(),
            resourceVersion: 1,
            payload: { employeeId: annaEmployee, startDate: "2098-12-22", endDate: "2098-12-23" },
            occurredAt: now,
            nextAttemptAt: now,
          },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      withUser(db, anna, (tx) =>
        tx.outboxEvent.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            type: "hirahr.absence.cancelled",
            version: 1,
            resourceType: "absence",
            resourceId: absenceA,
            resourceVersion: 1,
            payload: { employeeId: annaEmployee, startDate: "2098-12-07", endDate: "2098-12-11" },
            occurredAt: now,
            nextAttemptAt: now,
          },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("RLS i ograniczenia tabeli ogłoszeń zatrudnienia (integracja K-07, ADR-0123)", () => {
  const annaEmployee = uuidv7();
  const celinaEmployee = uuidv7();

  it("tabela employment_announcements ma włączone i wymuszone RLS oraz pełne prawa CRUD dla hira_hr_app", async () => {
    const rows = await db.$queryRaw<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname = 'employment_announcements'
    `;
    expect(rows).toEqual([{ relname: "employment_announcements", relrowsecurity: true, relforcerowsecurity: true }]);

    const privileges = await db.$queryRaw<
      { table: string; canSelect: boolean; canInsert: boolean; canUpdate: boolean; canDelete: boolean }[]
    >`
      SELECT relname AS "table",
             has_table_privilege(current_user, oid, 'SELECT') AS "canSelect",
             has_table_privilege(current_user, oid, 'INSERT') AS "canInsert",
             has_table_privilege(current_user, oid, 'UPDATE') AS "canUpdate",
             has_table_privilege(current_user, oid, 'DELETE') AS "canDelete"
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = 'employment_announcements'
    `;
    expect(privileges).toEqual([
      { table: "employment_announcements", canSelect: true, canInsert: true, canUpdate: true, canDelete: true },
    ]);
  });

  it("izoluje wiersze między firmami, a withOutboxWorker widzi tylko ogłoszenia bez dostępu do zapisu i umów", async () => {
    const acmeAnnouncementId = uuidv7();
    const globexAnnouncementId = uuidv7();
    const acmeContractId = uuidv7();
    const globexContractId = uuidv7();

    await withUser(db, anna, async (tx) => {
      await tx.employmentContract.create({
        data: {
          id: acmeContractId,
          organizationId: acme,
          employeeId: annaEmployee,
          type: "FIXED_TERM",
          startDate: new Date("2026-01-01"),
          endDate: new Date("2027-06-30"),
          fteNumerator: 1,
          fteDenominator: 1,
          createdByAccountId: anna.accountId,
        },
      });
      await tx.employmentAnnouncement.create({
        data: {
          id: acmeAnnouncementId,
          organizationId: acme,
          employeeId: annaEmployee,
          contractId: acmeContractId,
          announcedStartDate: new Date("2026-01-01"),
          nextCheckOn: new Date("2027-05-31"),
        },
      });
    });

    await withUser(db, celina, (tx) =>
      tx.employmentAnnouncement.create({
        data: {
          id: globexAnnouncementId,
          organizationId: globex,
          employeeId: celinaEmployee,
          contractId: globexContractId,
          announcedStartDate: new Date("2026-02-01"),
        },
      }),
    );

    const ids = [acmeAnnouncementId, globexAnnouncementId];
    // W kontekście firmy widać tylko własne ogłoszenia; bez kontekstu nic
    expect(await withUser(db, anna, (tx) => tx.employmentAnnouncement.count({ where: { id: { in: ids } } }))).toBe(1);
    expect(await withUser(db, celina, (tx) => tx.employmentAnnouncement.count({ where: { id: { in: ids } } }))).toBe(1);
    expect(await db.employmentAnnouncement.count({ where: { id: { in: ids } } })).toBe(0);

    // Próba zapisu ogłoszenia dla innej firmy jest odrzucana przez RLS
    await expect(
      withUser(db, anna, (tx) =>
        tx.employmentAnnouncement.create({
          data: {
            id: uuidv7(),
            organizationId: globex,
            employeeId: celinaEmployee,
            contractId: uuidv7(),
          },
        }),
      ),
    ).rejects.toThrow();

    // Proces w tle widzi wiersze obu firm przez worker_read, ale nie może ich zmieniać, dodawać ani usuwać
    const workerRows = await withOutboxWorker(db, (tx) =>
      tx.employmentAnnouncement.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }),
    );
    expect(workerRows).toHaveLength(2);

    await expect(
      withOutboxWorker(db, (tx) =>
        tx.employmentAnnouncement.create({
          data: {
            id: uuidv7(),
            organizationId: acme,
            employeeId: annaEmployee,
            contractId: uuidv7(),
          },
        }),
      ),
    ).rejects.toThrow();

    const workerUpdated = await withOutboxWorker(db, (tx) =>
      tx.employmentAnnouncement.updateMany({
        where: { id: acmeAnnouncementId },
        data: { nextCheckOn: null },
      }),
    );
    expect(workerUpdated.count).toBe(0);

    const workerDeleted = await withOutboxWorker(db, (tx) =>
      tx.employmentAnnouncement.deleteMany({ where: { id: acmeAnnouncementId } }),
    );
    expect(workerDeleted.count).toBe(0);

    // Rola procesu w tle nadal NIE ma wglądu w umowy
    expect(await withOutboxWorker(db, (tx) => tx.employmentContract.count())).toBe(0);

    // Po wyjściu z withOutboxWorker kontekst nie przecieka
    expect(await db.employmentAnnouncement.count({ where: { id: { in: ids } } })).toBe(0);

    // Sprzątanie wierszy testowych
    await withUser(db, anna, async (tx) => {
      await tx.employmentAnnouncement.deleteMany({ where: { id: acmeAnnouncementId } });
      await tx.employmentContract.deleteMany({ where: { id: acmeContractId } });
    });
    await withUser(db, celina, (tx) => tx.employmentAnnouncement.deleteMany({ where: { id: globexAnnouncementId } }));
  });
});

describe("RLS i ograniczenia ewidencji czasu pracy (integracja K-11, ADR-0122)", () => {
  const employeeId = uuidv7();
  const approved = {
    organizationId: acme,
    employeeId,
    month: "2026-11",
    state: "APPROVED",
    resourceVersion: 1,
    revision: 1,
    days: [],
    totals: {},
    approvedAt: new Date("2026-12-01T08:00:00Z"),
  } as const;

  it("zapisuje tylko proces firmy bez osoby, czyta tylko ta firma, a nikt nie usuwa", async () => {
    const [table] = await db.$queryRaw<{ enabled: boolean; forced: boolean }[]>`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
      FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = 'employee_timesheets'
    `;
    expect(table).toEqual({ enabled: true, forced: true });

    // Osoba z tej samej firmy i proces innej firmy nie zapiszą miesiąca
    await expect(withUser(db, anna, (tx) => tx.employeeTimesheet.create({ data: approved }))).rejects.toThrow();
    await expect(
      withOrganizationSystem(db, globex, (tx) => tx.employeeTimesheet.create({ data: approved })),
    ).rejects.toThrow();
    await withOrganizationSystem(db, acme, (tx) => tx.employeeTimesheet.create({ data: approved }));

    const count = (tx: Parameters<Parameters<typeof withUser>[2]>[0]) =>
      tx.employeeTimesheet.count({ where: { employeeId } });
    expect(await withUser(db, anna, count)).toBe(1);
    expect(await withUser(db, celina, count)).toBe(0);
    expect(await withOutboxWorker(db, count)).toBe(0);
    expect(await db.employeeTimesheet.count({ where: { employeeId } })).toBe(0);

    const changed = await withUser(db, anna, (tx) =>
      tx.employeeTimesheet.updateMany({ where: { employeeId }, data: { revision: 9 } }),
    );
    expect(changed.count).toBe(0);
    // Usunąć miesiąc może tylko zlecenie usunięcia danych osoby (K-26)
    expect((await withUser(db, anna, (tx) => tx.employeeTimesheet.deleteMany({ where: { employeeId } }))).count).toBe(
      0,
    );
    expect(
      (await withOrganizationSystem(db, acme, (tx) => tx.employeeTimesheet.deleteMany({ where: { employeeId } })))
        .count,
    ).toBe(0);
    expect(await withUser(db, anna, count)).toBe(1);
  });

  it("odrzuca niepełne zatwierdzenie i zły miesiąc (CHECK)", async () => {
    const other = { ...approved, employeeId: uuidv7() };
    const create = (data: object) =>
      withOrganizationSystem(db, acme, (tx) => tx.employeeTimesheet.create({ data: { ...other, ...data } }));
    await expect(create({ totals: undefined })).rejects.toThrow(/employee_timesheets_(snapshot|state)_check/);
    await expect(create({ month: "2026-13" })).rejects.toThrow(/employee_timesheets_month_check/);
    await expect(create({ state: "REOPENED" })).rejects.toThrow(/employee_timesheets_state_check/);
  });
});

describe("RLS i ograniczenia kosztów pracy (K-19, ADR-0128)", () => {
  const employeeId = uuidv7();
  const projectId = uuidv7();
  const publication = {
    organizationId: acme,
    month: "2026-11",
    revision: 1,
    fingerprint: "a".repeat(64),
    employeeCount: 3,
    missingCount: 0,
    publishedAt: new Date("2026-12-02T08:00:00Z"),
    publishedByAccountId: uuidv7(),
  };
  const costUnit = { organizationId: acme, employeeId, unitId: uuidv7(), updatedByAccountId: uuidv7() };
  const settings = { organizationId: acme, employmentSurchargeBp: 2048, updatedByAccountId: uuidv7() };
  const project = { organizationId: acme, projectId, name: "Portal klienta", resourceVersion: 1 };
  const projectMonth = {
    organizationId: acme,
    employeeId,
    month: "2026-11",
    resourceVersion: 1,
    projects: [{ projectId, minutes: 600 }],
    otherMinutes: 0,
  };
  const counts = async (tx: Parameters<Parameters<typeof withUser>[2]>[0]) => [
    await tx.laborCostSettings.count(),
    await tx.employeeCostUnit.count(),
    await tx.laborCostPublication.count(),
    await tx.kivotasksProject.count(),
    await tx.employeeProjectMonth.count(),
  ];

  it("ustawienia i przekazania zapisuje osoba z firmy, a dane z KivoTasks tylko proces firmy bez osoby", async () => {
    await withUser(db, anna, async (tx) => {
      await tx.laborCostSettings.create({ data: settings });
      await tx.employeeCostUnit.create({ data: costUnit });
      await tx.laborCostPublication.create({ data: publication });
    });
    await withOrganizationSystem(db, acme, async (tx) => {
      await tx.kivotasksProject.create({ data: project });
      await tx.employeeProjectMonth.create({ data: projectMonth });
    });
    expect(await withUser(db, anna, counts)).toEqual([1, 1, 1, 1, 1]);
    expect(await withUser(db, celina, counts)).toEqual([0, 0, 0, 0, 0]);
    expect(await withOutboxWorker(db, counts)).toEqual([0, 0, 0, 0, 0]);

    // Inna firma nic nie dopisze, a osoba nie poprawi czasu ani projektu z KivoTasks
    const month = "2026-10";
    const denied = [
      withUser(db, celina, (tx) => tx.laborCostPublication.create({ data: { ...publication, month } })),
      withOrganizationSystem(db, globex, (tx) => tx.employeeProjectMonth.create({ data: { ...projectMonth, month } })),
      withOrganizationSystem(db, acme, (tx) => tx.laborCostPublication.create({ data: { ...publication, month } })),
      withUser(db, anna, (tx) => tx.employeeProjectMonth.create({ data: { ...projectMonth, month } })),
      withUser(db, anna, (tx) => tx.kivotasksProject.create({ data: { ...project, projectId: uuidv7() } })),
    ];
    for (const result of await Promise.allSettled(denied)) expect(result.status).toBe("rejected");
    expect(await withUser(db, anna, (tx) => tx.employeeProjectMonth.updateMany({ data: { otherMinutes: 5 } }))).toEqual(
      {
        count: 0,
      },
    );
    expect(await withUser(db, celina, (tx) => tx.employeeCostUnit.deleteMany())).toEqual({ count: 0 });

    // Poza wyborem jednostki kosztów nikt niczego nie usuwa bez zlecenia z Core
    const deleted = await withUser(db, anna, async (tx) => [
      (await tx.laborCostSettings.deleteMany()).count,
      (await tx.laborCostPublication.deleteMany()).count,
      (await tx.kivotasksProject.deleteMany()).count,
      (await tx.employeeProjectMonth.deleteMany()).count,
      (await tx.employeeCostUnit.deleteMany()).count,
    ]);
    expect(deleted).toEqual([0, 0, 0, 0, 1]);
  });

  it("odrzuca narzut spoza 0-100% i przekazanie mniej niż trzech osób (CHECK)", async () => {
    await expect(
      withUser(db, anna, (tx) => tx.laborCostSettings.updateMany({ data: { mandateSurchargeBp: 10_001 } })),
    ).rejects.toThrow(/labor_cost_settings_surcharges_check/);
    await expect(
      withUser(db, anna, (tx) =>
        tx.laborCostPublication.create({ data: { ...publication, month: "2026-09", employeeCount: 2 } }),
      ),
    ).rejects.toThrow(/labor_cost_publications_counts_check/);
  });
});
