import "server-only";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { ApiFailure } from "./api";
import { config } from "./config";

export const STORAGE_UNAVAILABLE_MESSAGE = "Magazyn plików jest chwilowo niedostępny";

/** Limit nawiązania połączenia z S3/MinIO w ms. */
export const S3_CONNECTION_TIMEOUT_MS = 3_000;

/** Limit czasu pojedynczego żądania S3/MinIO w ms. */
export const S3_REQUEST_TIMEOUT_MS = 60_000;

/** Maksymalna liczba prób SDK przy operacjach S3/MinIO. */
export const S3_MAX_ATTEMPTS = 2;

/** Limit czasu best-effort usuwania obiektu S3/MinIO w ms. */
export const S3_DELETE_TIMEOUT_MS = 5_000;

/** Maksymalna liczba równoczesnych usunięć obiektów przy czyszczeniu prefiksu firmy. */
const DELETE_PREFIX_CONCURRENCY = 10;

export interface RawS3ConfigInput {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly bucketExplicitlySet: boolean;
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly nodeEnv: string | undefined;
}

export type S3ConfigDecision =
  | {
      readonly ok: true;
      readonly bucket: string;
      readonly clientConfig: S3ClientConfig;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

/**
 * Waliduje konfigurację S3 i buduje opcje `S3Client`:
 * - odrzuca częściowo ustawione poświadczenia statyczne (tylko klucz albo tylko sekret),
 * - w produkcji (`NODE_ENV === "production"`) wymaga jawnie ustawionego `HIRAHR_S3_BUCKET`,
 * - ustawia limity czasu połączenia i żądania oraz liczbę prób.
 */
export function resolveS3RuntimeConfig(input: RawS3ConfigInput): S3ConfigDecision {
  const hasAccessKey = input.accessKeyId.length > 0;
  const hasSecretKey = input.secretAccessKey.length > 0;
  if (hasAccessKey !== hasSecretKey) {
    return {
      ok: false,
      reason:
        "Ustawiono tylko jedną ze zmiennych HIRAHR_S3_ACCESS_KEY_ID / HIRAHR_S3_SECRET_ACCESS_KEY; ustaw obie albo pozostaw obie puste dla domyślnego łańcucha poświadczeń.",
    };
  }

  if (input.nodeEnv === "production" && (!input.bucketExplicitlySet || input.bucket.length === 0)) {
    return {
      ok: false,
      reason: "W środowisku produkcyjnym zmienna HIRAHR_S3_BUCKET musi być jawnie ustawiona.",
    };
  }

  // Akta osobowe i podpisy żądań (klucz S3) nie mogą iść otwartym tekstem: w produkcji tylko HTTPS
  if (input.nodeEnv === "production" && input.endpoint && !/^https:\/\//i.test(input.endpoint.trim())) {
    return {
      ok: false,
      reason: "W środowisku produkcyjnym HIRAHR_S3_ENDPOINT musi używać HTTPS.",
    };
  }

  const clientConfig: S3ClientConfig = {
    region: input.region,
    forcePathStyle: input.forcePathStyle,
    maxAttempts: S3_MAX_ATTEMPTS,
    requestHandler: {
      connectionTimeout: S3_CONNECTION_TIMEOUT_MS,
      requestTimeout: S3_REQUEST_TIMEOUT_MS,
    },
    ...(input.endpoint ? { endpoint: input.endpoint } : {}),
    ...(hasAccessKey && hasSecretKey
      ? {
          credentials: {
            accessKeyId: input.accessKeyId,
            secretAccessKey: input.secretAccessKey,
          },
        }
      : {}),
  };

  return { ok: true, bucket: input.bucket, clientConfig };
}

interface CachedS3Client {
  readonly signature: string;
  readonly client: S3Client;
}

const processGlobal = globalThis as typeof globalThis & {
  __hirahrS3Client?: CachedS3Client;
};

function currentClientSignature(input: RawS3ConfigInput): string {
  return JSON.stringify([
    input.endpoint,
    input.region,
    input.bucket,
    input.bucketExplicitlySet,
    input.forcePathStyle,
    input.accessKeyId,
    input.secretAccessKey,
    input.nodeEnv ?? "",
  ]);
}

function getS3ClientAndBucket(): { client: S3Client; bucket: string } {
  const rawInput: RawS3ConfigInput = {
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    bucket: config.s3Bucket,
    bucketExplicitlySet: Boolean(process.env.HIRAHR_S3_BUCKET?.trim()),
    forcePathStyle: config.s3ForcePathStyle,
    accessKeyId: config.s3AccessKeyId,
    secretAccessKey: config.s3SecretAccessKey,
    nodeEnv: process.env.NODE_ENV,
  };

  const decision = resolveS3RuntimeConfig(rawInput);
  if (!decision.ok) {
    console.error(`[hirahr.storage] Błąd konfiguracji S3: ${decision.reason}`);
    throw new ApiFailure(503, "INTERNAL_ERROR", STORAGE_UNAVAILABLE_MESSAGE);
  }

  const signature = currentClientSignature(rawInput);
  if (processGlobal.__hirahrS3Client?.signature === signature) {
    return { client: processGlobal.__hirahrS3Client.client, bucket: decision.bucket };
  }

  processGlobal.__hirahrS3Client?.client.destroy();

  const client = new S3Client(decision.clientConfig);
  processGlobal.__hirahrS3Client = { signature, client };
  return { client, bucket: decision.bucket };
}

/** Zamyka i resetuje buforowanego klienta S3 (np. przy sprzątaniu w testach). */
export function resetFileStorageClient(): void {
  processGlobal.__hirahrS3Client?.client.destroy();
  delete processGlobal.__hirahrS3Client;
}

function isNotFoundS3Error(error: unknown): boolean {
  if (error instanceof NoSuchKey) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (record.name === "NoSuchKey" || record.name === "NotFound") return true;
  if (record.Code === "NoSuchKey" || record.Code === "NotFound") return true;
  if (record.$metadata?.httpStatusCode === 404) return true;
  return false;
}

function isMissingObjectS3Error(error: unknown): boolean {
  if (error instanceof NoSuchKey) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; Code?: unknown };
  return record.name === "NoSuchKey" || record.Code === "NoSuchKey";
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function describeStorageError(error: unknown): string {
  if (!error || typeof error !== "object") return "UnknownError";
  const record = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof record.name === "string" && record.name ? record.name : "StorageError";
  const httpStatus = record.$metadata?.httpStatusCode;
  return typeof httpStatus === "number" ? `${name} (HTTP ${httpStatus})` : name;
}

function mapStorageError(operation: string, error: unknown, quiet = false): ApiFailure {
  if (error instanceof ApiFailure) return error;
  if (!quiet) {
    console.warn(`[hirahr.storage] Błąd operacji ${operation} (${describeStorageError(error)}).`);
  }
  return new ApiFailure(503, "INTERNAL_ERROR", STORAGE_UNAVAILABLE_MESSAGE);
}

/** Zapisuje obiekt w magazynie S3 pod zadanym kluczem. */
export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  try {
    const { client, bucket } = getS3ClientAndBucket();
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: body.byteLength,
      }),
    );
  } catch (error) {
    throw mapStorageError("putObject", error);
  }
}

/** Pobiera bajty obiektu z magazynu S3; brak obiektu zwraca `404 NOT_FOUND`. */
export async function getObject(key: string, options?: { readonly abortSignal?: AbortSignal }): Promise<Uint8Array> {
  try {
    const { client, bucket } = getS3ClientAndBucket();
    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
      options?.abortSignal ? { abortSignal: options.abortSignal } : undefined,
    );
    if (!response.Body) {
      throw new ApiFailure(503, "INTERNAL_ERROR", STORAGE_UNAVAILABLE_MESSAGE);
    }
    return await response.Body.transformToByteArray();
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    if (isNotFoundS3Error(error)) {
      throw new ApiFailure(404, "NOT_FOUND", "Nie znaleziono dokumentu");
    }
    const clientAborted = Boolean(options?.abortSignal?.aborted && isAbortError(error));
    throw mapStorageError("getObject", error, clientAborted);
  }
}

/** Usuwa obiekt z magazynu S3 pod wskazanym kluczem; brak obiektu (`NoSuchKey`) traktuje jak sukces. */
export async function deleteObject(key: string, options?: { readonly abortSignal?: AbortSignal }): Promise<void> {
  options?.abortSignal?.throwIfAborted();
  try {
    const { client, bucket } = getS3ClientAndBucket();
    const timeoutSignal = AbortSignal.timeout(S3_DELETE_TIMEOUT_MS);
    const abortSignal = options?.abortSignal ? AbortSignal.any([options.abortSignal, timeoutSignal]) : timeoutSignal;
    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
      { abortSignal },
    );
  } catch (error) {
    if (options?.abortSignal?.aborted) {
      options.abortSignal.throwIfAborted();
    }
    if (isMissingObjectS3Error(error)) return;
    throw mapStorageError("deleteObject", error);
  }
}

/**
 * Usuwa wszystkie obiekty z podanym prefiksem (także osierocone), idąc stronami `ListObjectsV2`.
 * Równolegle usuwa najwyżej 10 obiektów; brak obiektu to sukces, a inny błąd przerywa operację.
 */
export async function deleteObjectsByPrefix(prefix: string, signal?: AbortSignal): Promise<void> {
  if (!prefix || prefix.trim() !== prefix || !prefix.endsWith("/") || prefix.replaceAll("/", "").length === 0) {
    throw new Error("Nieprawidłowy prefiks magazynu plików");
  }
  signal?.throwIfAborted();
  let continuationToken: string | undefined;
  do {
    signal?.throwIfAborted();
    let page;
    try {
      const { client, bucket } = getS3ClientAndBucket();
      page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
        signal ? { abortSignal: signal } : undefined,
      );
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      throw mapStorageError("deleteObjectsByPrefix", error);
    }
    const keys = (page.Contents ?? [])
      .map((item) => item.Key)
      .filter((key): key is string => typeof key === "string" && key.length > 0 && key.startsWith(prefix));
    if (keys.length > 0) {
      let nextIndex = 0;
      let firstError: unknown = null;
      const workers = Array.from({ length: Math.min(DELETE_PREFIX_CONCURRENCY, keys.length) }, async () => {
        while (firstError === null && !signal?.aborted) {
          const key = keys[nextIndex++];
          if (key === undefined) return;
          try {
            await deleteObject(key, signal ? { abortSignal: signal } : undefined);
          } catch (error) {
            if (firstError === null) firstError = error;
          }
        }
      });
      await Promise.all(workers);
      signal?.throwIfAborted();
      if (firstError !== null) throw firstError;
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    // Ucięta lista bez znacznika następnej strony: lepiej ponowić, niż potwierdzić usunięcie części plików
    if (page.IsTruncated && !continuationToken) {
      throw mapStorageError("deleteObjectsByPrefix", new Error("Brak znacznika następnej strony"));
    }
  } while (continuationToken);
}
