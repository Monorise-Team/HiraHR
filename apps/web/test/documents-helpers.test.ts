import { DeleteObjectCommand, ListObjectsV2Command, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DOCUMENT_CATEGORY_LABELS,
  formatFileSize,
  formatRetention,
  formatStorageBanner,
  formatStorageUsageText,
  groupDocumentsByCategory,
  isInlineDocumentType,
  suggestTitleFromFileName,
} from "@/app/app/documents-ui";
import {
  buildContentDisposition,
  buildDocumentStorageKey,
  buildOrganizationDocumentsPrefix,
  computeSha256Hex,
  computeStorageUsage,
  detectDocumentContentType,
  documentContentHeaders,
  formatMaxFileLimitMessage,
  formatStorageLimitMessage,
  isInlineDocumentContentType,
  matchesIfNoneMatch,
  sanitizeDocumentFileName,
  titleFromFileName,
} from "@/server/document-helpers";
import { computeRetention, documentRecordId } from "@/server/documents-service";
import { decryptBytesWith, encryptBytesWith, generateKeyEntry, parseKeyring } from "@/server/field-encryption";
import { deleteObjectsByPrefix, resetFileStorageClient, resolveS3RuntimeConfig } from "@/server/file-storage";

const fileContext = { organizationId: "org-1", recordId: "doc-1", field: "file" };

describe("szyfrowanie plików dokumentów (HRB1 / AES-256-GCM)", () => {
  it("szyfruje losowo, zachowuje nagłówek HRB1 i odszyfrowuje oryginalne bajty", () => {
    const ring = parseKeyring([generateKeyEntry("k1")])!;
    const plain = Buffer.from("%PDF-1.4\nTreść umowy Anny Nowak\n%%EOF", "utf8");

    const first = encryptBytesWith(ring, plain, fileContext);
    const second = encryptBytesWith(ring, plain, fileContext);
    const firstBuf = Buffer.from(first.data);
    const secondBuf = Buffer.from(second.data);

    expect(first.keyId).toBe("k1");
    expect(firstBuf.subarray(0, 4).toString("ascii")).toBe("HRB1");
    expect(firstBuf[4]).toBe(2);
    expect(firstBuf.subarray(5, 7).toString("ascii")).toBe("k1");
    expect(firstBuf.equals(secondBuf)).toBe(false);
    expect(firstBuf.includes(Buffer.from("%PDF"))).toBe(false);
    expect(firstBuf.includes(Buffer.from("Anny Nowak"))).toBe(false);

    expect(Buffer.from(decryptBytesWith(ring, first.data, fileContext)).equals(plain)).toBe(true);
    expect(Buffer.from(decryptBytesWith(ring, second.data, fileContext)).equals(plain)).toBe(true);
  });

  it("odrzuca naruszony szyfrogram, błędny nagłówek oraz niezgodny kontekst AAD", () => {
    const ring = parseKeyring([generateKeyEntry("k1")])!;
    const plain = Buffer.from("%PDF-1.4\nTajne dane", "utf8");
    const { data } = encryptBytesWith(ring, plain, fileContext);

    // Przeniesienie do innej firmy, innego dokumentu albo innego pola
    expect(() => decryptBytesWith(ring, data, { ...fileContext, organizationId: "org-2" })).toThrow();
    expect(() => decryptBytesWith(ring, data, { ...fileContext, recordId: "doc-2" })).toThrow();
    expect(() => decryptBytesWith(ring, data, { ...fileContext, field: "other" })).toThrow();

    // Zmiana bajtu w szyfrogramie lub znaczniku GCM
    const tamperedCiphertext = Buffer.from(data);
    tamperedCiphertext[5 + 2 + 12]! ^= 0xff;
    expect(() => decryptBytesWith(ring, tamperedCiphertext, fileContext)).toThrow();

    const tamperedTag = Buffer.from(data);
    tamperedTag[tamperedTag.length - 1]! ^= 0x01;
    expect(() => decryptBytesWith(ring, tamperedTag, fileContext)).toThrow();

    // Błędna sygnatura lub ucięty bufor
    const badMagic = Buffer.from(data);
    badMagic.write("XXXX", 0, "ascii");
    expect(() => decryptBytesWith(ring, badMagic, fileContext)).toThrow();
    expect(() => decryptBytesWith(ring, data.subarray(0, 10), fileContext)).toThrow();
  });

  it("obsługuje rotację kluczy: nowy klucz szyfruje nowe pliki, stary nadal odszyfrowuje starsze", () => {
    const oldKey = generateKeyEntry("k1");
    const oldRing = parseKeyring([oldKey])!;
    const plain = Buffer.from("%PDF-1.7\nŚwiadectwo pracy", "utf8");
    const encryptedOld = encryptBytesWith(oldRing, plain, fileContext);

    const rotatedRing = parseKeyring([generateKeyEntry("k2"), oldKey])!;
    expect(Buffer.from(decryptBytesWith(rotatedRing, encryptedOld.data, fileContext)).equals(plain)).toBe(true);

    const encryptedNew = encryptBytesWith(rotatedRing, plain, fileContext);
    expect(encryptedNew.keyId).toBe("k2");
    expect(Buffer.from(decryptBytesWith(rotatedRing, encryptedNew.data, fileContext)).equals(plain)).toBe(true);

    const unknownKeyRing = parseKeyring([generateKeyEntry("k3")])!;
    expect(() => decryptBytesWith(unknownKeyRing, encryptedOld.data, fileContext)).toThrow(/Brak klucza/);
  });
});

describe("rozpoznawanie typu pliku, nazwy i nagłówki HTTP", () => {
  it("rozpoznaje PDF, obrazy i dokumenty biurowe wyłącznie po bajtach magicznych", () => {
    expect(detectDocumentContentType(Buffer.from("%PDF-1.4\n..."))).toBe("application/pdf");
    expect(detectDocumentContentType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))).toBe(
      "image/png",
    );
    expect(detectDocumentContentType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectDocumentContentType(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(detectDocumentContentType(Buffer.from("RIFF\x24\x00\x00\x00WEBP"))).toBe("image/webp");

    const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    expect(detectDocumentContentType(zipMagic, "umowa.docx")).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(detectDocumentContentType(zipMagic, "ewidencja.XLSX")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(detectDocumentContentType(zipMagic, "pismo.odt")).toBe("application/vnd.oasis.opendocument.text");
    expect(detectDocumentContentType(zipMagic, "zestawienie.ods")).toBe(
      "application/vnd.oasis.opendocument.spreadsheet",
    );
    expect(detectDocumentContentType(zipMagic, "archiwum.zip")).toBeNull();

    // Nieobsługiwane / niebezpieczne formaty (HTML, SVG, EXE, losowy tekst) są odrzucane
    expect(detectDocumentContentType(Buffer.from("<html><script>alert(1)</script></html>"), "x.pdf")).toBeNull();
    expect(detectDocumentContentType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), "a.svg")).toBeNull();
    expect(detectDocumentContentType(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), "program.exe")).toBeNull();
    expect(detectDocumentContentType(Buffer.from("zwykly tekst"), "notatka.txt")).toBeNull();
  });

  it("oczyszcza nazwy plików i wyprowadza domyślny tytuł", () => {
    expect(sanitizeDocumentFileName("../../../tajne/umowa_2026.pdf")).toBe("umowa_2026.pdf");
    expect(sanitizeDocumentFileName("C:\\Users\\Anna\\zaświadczenie\u202E.pdf")).toBe("zaświadczenie.pdf");
    expect(sanitizeDocumentFileName("...ukryty.pdf")).toBe("ukryty.pdf");
    expect(sanitizeDocumentFileName("   \u0000\u200B...   ")).toBe("plik");
    const longName = sanitizeDocumentFileName(`${"a".repeat(300)}.pdf`);
    expect(longName.length).toBe(255);
    // Przycięcie zachowuje rozszerzenie (typ pliku i nazwa przy pobieraniu)
    expect(longName.endsWith(".pdf")).toBe(true);
    expect(sanitizeDocumentFileName(`${"ż".repeat(300)}.docx`).endsWith(".docx")).toBe(true);

    expect(titleFromFileName("Umowa o pracę 2026.pdf")).toBe("Umowa o pracę 2026");
    expect(titleFromFileName("bez_rozszerzenia")).toBe("bez_rozszerzenia");
  });

  it("buduje Content-Disposition (inline dla PDF i obrazów, attachment dla reszty) i klucz bez nazwy pliku", () => {
    const pdfDisposition = buildContentDisposition("Zaświadczenie ZUS.pdf", "application/pdf");
    expect(pdfDisposition).toContain("inline; ");
    expect(pdfDisposition).toContain('filename="Za_wiadczenie ZUS.pdf"');
    expect(pdfDisposition).toContain("filename*=UTF-8''Za%C5%9Bwiadczenie%20ZUS.pdf");

    const imgDisposition = buildContentDisposition('skan "dowód".png', "image/png");
    expect(imgDisposition).toContain("inline; ");
    expect(imgDisposition).toContain('filename="skan _dow_d_.png"');

    const docxDisposition = buildContentDisposition(
      "Zakres obowiązków.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(docxDisposition).toContain("attachment; ");
    expect(isInlineDocumentContentType("application/pdf")).toBe(true);
    expect(isInlineDocumentContentType("image/webp")).toBe(true);
    expect(isInlineDocumentContentType("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(
      false,
    );

    // PDF w karcie bez `sandbox` (wtyczka PDF w Chromium), obrazy i reszta z `sandbox`; zawsze no-store
    const pdfHeaders = documentContentHeaders("application/pdf", true);
    expect(pdfHeaders["Content-Security-Policy"]).not.toContain("sandbox");
    expect(pdfHeaders["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
    expect(pdfHeaders["Cache-Control"]).toBe("no-store");
    expect(documentContentHeaders("image/png", true)["Content-Security-Policy"]).toContain("sandbox");
    expect(documentContentHeaders("application/zip", false)["Content-Security-Policy"]).toBe(
      "default-src 'none'; sandbox; frame-ancestors 'none'",
    );

    const prefix = buildOrganizationDocumentsPrefix("org-1");
    expect(prefix).toBe("documents/org-1/");
    expect(() => buildOrganizationDocumentsPrefix("")).toThrow();
    expect(() => buildOrganizationDocumentsPrefix("   ")).toThrow();
    expect(() => buildOrganizationDocumentsPrefix("org-1/other")).toThrow();

    const key = buildDocumentStorageKey({ organizationId: "org-1", employeeId: "emp-1", documentId: "doc-1" });
    expect(key).toBe(`${prefix}emp-1/doc-1`);
    expect(computeSha256Hex(Buffer.from("abc"))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sprawdza If-None-Match, stan zużycia miejsca i konfigurację S3", () => {
    const etag = '"abc123"';
    expect(matchesIfNoneMatch('"abc123"', etag)).toBe(true);
    expect(matchesIfNoneMatch('W/"abc123"', etag)).toBe(true);
    expect(matchesIfNoneMatch("*", etag)).toBe(true);
    expect(matchesIfNoneMatch('"other", "abc123"', etag)).toBe(true);
    expect(matchesIfNoneMatch('"other"', etag)).toBe(false);
    expect(matchesIfNoneMatch(null, etag)).toBe(false);

    // 300 B w innych aplikacjach firmy przy limicie 1000 B
    const allowance = { limitBytes: 1000, otherProductsBytes: 300 };
    expect(computeStorageUsage(100, allowance, 250)).toMatchObject({ usedBytes: 400, quotaBytes: 1000, state: "OK" });
    expect(computeStorageUsage(500, allowance, 250).state).toBe("WARNING");
    expect(computeStorageUsage(700, allowance, 250).state).toBe("FULL");
    // Core nie odpowiada: znamy tylko dokumenty HiraHR, bez limitu i ostrzeżeń
    expect(computeStorageUsage(5000, null, 250)).toMatchObject({ usedBytes: 5000, quotaBytes: null, state: "OK" });
    expect(formatStorageLimitMessage(10 * 1024 ** 3)).toBe(
      "Firma wykorzystała miejsce na pliki (10 GB). Usuń niepotrzebne pliki albo poproś Ownera o więcej miejsca.",
    );
    expect(formatMaxFileLimitMessage(25 * 1024 * 1024)).toBe("Plik jest większy niż 25 MB");

    expect(
      resolveS3RuntimeConfig({
        endpoint: "",
        region: "eu-central-1",
        bucket: "hira-hr-documents",
        bucketExplicitlySet: true,
        forcePathStyle: false,
        accessKeyId: "only-key",
        secretAccessKey: "",
        nodeEnv: "test",
      }).ok,
    ).toBe(false);
    expect(
      resolveS3RuntimeConfig({
        endpoint: "",
        region: "eu-central-1",
        bucket: "hira-hr-documents",
        bucketExplicitlySet: false,
        forcePathStyle: false,
        accessKeyId: "",
        secretAccessKey: "",
        nodeEnv: "production",
      }).ok,
    ).toBe(false);
    const production = {
      region: "eu-central-1",
      bucket: "hira-hr-documents",
      bucketExplicitlySet: true,
      forcePathStyle: false,
      accessKeyId: "key",
      secretAccessKey: "secret",
      nodeEnv: "production",
    };
    // Klucz S3 i akta nie mogą iść otwartym tekstem w produkcji
    expect(resolveS3RuntimeConfig({ ...production, endpoint: "http://storage.example" }).ok).toBe(false);
    expect(resolveS3RuntimeConfig({ ...production, endpoint: "https://storage.example" }).ok).toBe(true);
    expect(resolveS3RuntimeConfig({ ...production, endpoint: "" }).ok).toBe(true);
  });
});

describe("okres przechowywania akt osobowych (art. 94 pkt 9b KP)", () => {
  it("dla braku umów o pracę (same zlecenia/B2B lub pusto) zwraca NO_EMPLOYMENT_CONTRACT", () => {
    expect(computeRetention([], "2026-12-01")).toEqual({
      until: null,
      reason: "NO_EMPLOYMENT_CONTRACT",
      employmentEndDate: null,
      expired: false,
    });
    expect(computeRetention([{ type: "B2B", endDate: "2025-06-30" }], "2026-12-01")).toEqual({
      until: null,
      reason: "NO_EMPLOYMENT_CONTRACT",
      employmentEndDate: null,
      expired: false,
    });
  });

  it("dla trwającej umowy o pracę (bez daty końca lub kończącej się dziś albo później) zwraca EMPLOYED", () => {
    expect(computeRetention([{ type: "INDEFINITE", endDate: null }], "2026-12-01")).toEqual({
      until: null,
      reason: "EMPLOYED",
      employmentEndDate: null,
      expired: false,
    });
    expect(
      computeRetention(
        [
          { type: "PROBATION", endDate: "2024-03-31" },
          { type: "FIXED_TERM", endDate: "2026-12-01" },
        ],
        "2026-12-01",
      ),
    ).toEqual({
      until: null,
      reason: "EMPLOYED",
      employmentEndDate: null,
      expired: false,
    });
  });

  it("po zakończeniu wszystkich umów o pracę liczy 31 grudnia roku końca + 10 lat i wykrywa upływ terminu", () => {
    expect(
      computeRetention(
        [
          { type: "PROBATION", endDate: "2024-03-31" },
          { type: "FIXED_TERM", endDate: "2025-06-30" },
          { type: "MANDATE", endDate: null },
        ],
        "2026-12-01",
      ),
    ).toEqual({
      until: "2035-12-31",
      reason: "ENDED",
      employmentEndDate: "2025-06-30",
      expired: false,
    });

    // Ostatniego dnia terminu jeszcze nie wygasło; dzień później już tak
    expect(computeRetention([{ type: "FIXED_TERM", endDate: "2015-05-10" }], "2025-12-31")).toEqual({
      until: "2025-12-31",
      reason: "ENDED",
      employmentEndDate: "2015-05-10",
      expired: false,
    });
    expect(computeRetention([{ type: "FIXED_TERM", endDate: "2015-05-10" }], "2026-01-01")).toEqual({
      until: "2025-12-31",
      reason: "ENDED",
      employmentEndDate: "2015-05-10",
      expired: true,
    });
  });
});

describe("pomocniki interfejsu dokumentów", () => {
  it("formatuje polskie nazwy części, rozmiary plików, termin przechowywania i grupowanie", () => {
    expect(DOCUMENT_CATEGORY_LABELS.A).toBe("Część A — dokumenty z ubiegania się o zatrudnienie");
    expect(DOCUMENT_CATEGORY_LABELS.B).toBe("Część B — nawiązanie stosunku pracy i przebieg zatrudnienia");
    expect(DOCUMENT_CATEGORY_LABELS.C).toBe("Część C — ustanie zatrudnienia");
    expect(DOCUMENT_CATEGORY_LABELS.D).toBe("Część D — odpowiedzialność porządkowa i inne kary");
    expect(DOCUMENT_CATEGORY_LABELS.E).toBe(
      "Część E — kontrola trzeźwości i obecności środków działających podobnie do alkoholu",
    );
    expect(DOCUMENT_CATEGORY_LABELS.OTHER).toBe("Dokumenty dodatkowe");

    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(1536)).toBe("1,5 kB");
    expect(formatFileSize(1_258_291)).toBe("1,2 MB");
    expect(formatFileSize(1_073_741_824)).toBe("1 GB");

    const employedRetention = formatRetention({
      until: null,
      reason: "EMPLOYED",
      employmentEndDate: null,
      expired: false,
    });
    expect(employedRetention.tone).toBe("neutral");
    expect(employedRetention.text).toContain("10-letni");

    const endedRetention = formatRetention({
      until: "2035-12-31",
      reason: "ENDED",
      employmentEndDate: "2025-06-30",
      expired: false,
    });
    expect(endedRetention.tone).toBe("neutral");
    expect(endedRetention.text).toContain("31 grudnia 2035");

    const expiredRetention = formatRetention({
      until: "2025-12-31",
      reason: "ENDED",
      employmentEndDate: "2015-06-30",
      expired: true,
    });
    expect(expiredRetention.tone).toBe("warning");
    expect(expiredRetention.text).toContain("Minął termin");

    const okUsage = {
      usedBytes: 512 * 1024 * 1024,
      quotaBytes: 1024 * 1024 * 1024,
      maxFileBytes: 25 * 1024 * 1024,
      usedRatio: 0.5,
      state: "OK" as const,
    };
    expect(formatStorageUsageText(okUsage)).toContain("512 MB z 1 GB (50%)");
    expect(formatStorageBanner(okUsage)).toBeNull();
    expect(formatStorageBanner({ ...okUsage, usedRatio: 0.85, state: "WARNING" })?.tone).toBe("warning");
    expect(formatStorageBanner({ ...okUsage, usedRatio: 1, state: "FULL" })?.tone).toBe("danger");
    const unknownLimit = { ...okUsage, quotaBytes: null, usedRatio: 0 };
    expect(formatStorageUsageText(unknownLimit)).toBe("Dokumenty w HiraHR: 512 MB · maks. plik 25 MB");
    expect(formatStorageBanner(unknownLimit)).toBeNull();

    expect(suggestTitleFromFileName("Umowa_Anny.pdf")).toBe("Umowa_Anny");
    expect(isInlineDocumentType("application/pdf")).toBe(true);
    expect(isInlineDocumentType("image/jpeg")).toBe(true);
    expect(isInlineDocumentType("application/vnd.oasis.opendocument.text")).toBe(false);

    const grouped = groupDocumentsByCategory([
      {
        id: "1",
        employeeId: "e1",
        category: "OTHER",
        title: "Certyfikat",
        fileName: "c.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
        documentDate: null,
        visibleToEmployee: false,
        notes: null,
        uploadedBy: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        contentUrl: "/api/v1/documents/1/content",
        access: { canManage: true },
      },
      {
        id: "2",
        employeeId: "e1",
        category: "A",
        title: "Kwestionariusz",
        fileName: "q.pdf",
        contentType: "application/pdf",
        sizeBytes: 10,
        documentDate: null,
        visibleToEmployee: true,
        notes: null,
        uploadedBy: null,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        contentUrl: "/api/v1/documents/2/content",
        access: { canManage: true },
      },
    ]);
    expect(grouped.map((g) => g.category)).toEqual(["A", "OTHER"]);
  });
});

describe("wiązanie szyfrogramu pliku z osobą i dokumentem", () => {
  it("plik zaszyfrowany dla jednej osoby nie odszyfruje się jako dokument innej osoby", () => {
    const keyring = parseKeyring([generateKeyEntry("k1")])!;
    const anna = { organizationId: "org-1", recordId: documentRecordId("emp-anna", "doc-1"), field: "file" };
    const piotr = { organizationId: "org-1", recordId: documentRecordId("emp-piotr", "doc-1"), field: "file" };
    const encrypted = encryptBytesWith(keyring, Buffer.from("akta"), anna);
    expect(Buffer.from(decryptBytesWith(keyring, encrypted.data, anna)).toString()).toBe("akta");
    expect(() => decryptBytesWith(keyring, encrypted.data, piotr)).toThrow();
  });
});

describe("deleteObjectsByPrefix", () => {
  beforeEach(() => {
    resetFileStorageClient();
    vi.stubEnv("HIRAHR_S3_BUCKET", "test-bucket");
    vi.stubEnv("HIRAHR_S3_REGION", "eu-central-1");
    vi.stubEnv("HIRAHR_S3_ENDPOINT", "http://127.0.0.1:9038");
    vi.stubEnv("HIRAHR_S3_FORCE_PATH_STYLE", "true");
    vi.stubEnv("HIRAHR_S3_ACCESS_KEY_ID", "test-key");
    vi.stubEnv("HIRAHR_S3_SECRET_ACCESS_KEY", "test-secret");
  });

  afterEach(() => {
    resetFileStorageClient();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("przechodzi dwie strony ListObjectsV2, ogranicza równoległość do 10 i ignoruje brak obiektu", async () => {
    const page1Keys = Array.from({ length: 12 }, (_, index) => `documents/org-1/emp-1/doc-${index + 1}`);
    const page2Keys = ["documents/org-1/emp-2/doc-13", "documents/org-1/emp-2/doc-14"];
    const deletedKeys: string[] = [];
    const tokens: Array<string | undefined> = [];
    let inFlight = 0;
    let maxInFlight = 0;

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof ListObjectsV2Command) {
        tokens.push(command.input.ContinuationToken);
        if (!command.input.ContinuationToken) {
          return {
            Contents: page1Keys.map((Key) => ({ Key })),
            IsTruncated: true,
            NextContinuationToken: "strona-2",
          };
        }
        return {
          Contents: page2Keys.map((Key) => ({ Key })),
          IsTruncated: false,
        };
      }
      if (command instanceof DeleteObjectCommand) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        const key = command.input.Key ?? "";
        deletedKeys.push(key);
        if (key === page1Keys[0]) {
          throw new NoSuchKey({ message: "Missing", $metadata: { httpStatusCode: 404 } });
        }
        return {};
      }
      throw new Error("Nieoczekiwana komenda S3");
    });

    await deleteObjectsByPrefix("documents/org-1/");

    expect(tokens).toEqual([undefined, "strona-2"]);
    expect(maxInFlight).toBeLessThanOrEqual(10);
    expect(deletedKeys.sort()).toEqual([...page1Keys, ...page2Keys].sort());
  });

  it("przerywa operację przy błędzie usuwania i nie wypisuje kluczy obiektów", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const secretKey = "documents/org-1/emp-1/tajny-plik";

    vi.spyOn(S3Client.prototype, "send").mockImplementation(async (command: unknown) => {
      if (command instanceof ListObjectsV2Command) {
        return { Contents: [{ Key: secretKey }], IsTruncated: false };
      }
      if (command instanceof DeleteObjectCommand) {
        const error = Object.assign(new Error(`Failure for ${secretKey}`), {
          name: "InternalError",
          $metadata: { httpStatusCode: 500 },
        });
        throw error;
      }
      throw new Error("Nieoczekiwana komenda S3");
    });

    await expect(deleteObjectsByPrefix("documents/org-1/")).rejects.toMatchObject({ status: 503 });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain(secretKey);
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain("tajny-plik");
  });

  it("odrzuca pusty prefiks lub prefiks bez końcowego ukośnika bez wywołania S3", async () => {
    const sendSpy = vi.spyOn(S3Client.prototype, "send");
    for (const invalid of ["", "   ", "/", "//", "documents/org-1", " documents/org-1/"]) {
      await expect(deleteObjectsByPrefix(invalid)).rejects.toThrow(/prefiks/i);
    }
    expect(sendSpy).not.toHaveBeenCalled();
  });
});
