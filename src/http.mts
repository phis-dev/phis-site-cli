import { PHIS_MEMBER_TOKEN_HEADER, PHIS_SITE_KEY_HEADER, PHIS_TOKEN_HEADER } from "@phis/contracts/http";

import { PhisSiteRefusal, closePhisSentence } from "./refusal.mts";

/**
 * The two HTTP clients of `phis-site`. `core` speaks to Core with the Site's key (T1); `site` speaks to the
 * running Site process on this host with a member's token (T2) and the Site's key, which proves a local
 * caller of the Site's own account. Neither puts a header into an error.
 */

export type PhisHttpRequest = {
  method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  json?: unknown;
  form?: FormData;
  /** Raw bytes of an upload; a Blob over a file is read from the disk as it is sent. */
  blob?: Blob;
  contentType?: string;
  /** Statuses other than 2xx that are an answer and not a failure. */
  accept?: readonly number[];
  timeoutMs?: number;
};

export type PhisHttpAnswer<T> = { status: number; body: T };

export class PhisHttpError extends PhisSiteRefusal {
  readonly status: number;
  /** The `code` of the answer, where it has one. */
  readonly code: string | undefined;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "PhisHttpError";
    this.status = status;
    this.body = body;
    const code = (body as { code?: unknown } | null)?.code;
    this.code = typeof code === "string" ? code : undefined;
  }
}

/** The peer did not answer at all. */
export class PhisUnreachableError extends PhisSiteRefusal {
  /** The request had left this process, so the other side may have acted on it; true where that is not known. */
  readonly sent: boolean;
  /** This process's own clock ended the request. */
  readonly timedOut: boolean;

  constructor(message: string, delivery: { sent?: boolean; timedOut?: boolean } = {}) {
    super(message);
    this.name = "PhisUnreachableError";
    this.sent = delivery.sent ?? true;
    this.timedOut = delivery.timedOut ?? false;
  }
}

/** Failures of the connection itself: nothing of the request went out. */
const NOT_SENT = /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|connect ETIMEDOUT|CONNECT_TIMEOUT|Connect Timeout|bad port|CERT_/u;
/** Clocks of this process: the request's own signal, and the header and body limits of Node's `fetch`. */
const OWN_CLOCK = /TimeoutError|aborted due to timeout|HEADERS_TIMEOUT|BODY_TIMEOUT|(Headers|Body) Timeout/u;

function unreachable(message: string, error: unknown, signal: AbortSignal) {
  const failure = error as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const text = [failure.name, failure.message, failure.cause?.code, failure.cause?.message].join(" ");
  const timedOut = signal.aborted || OWN_CLOCK.test(text);
  return new PhisUnreachableError(message, { sent: timedOut || !NOT_SENT.test(text), timedOut });
}

export type PhisHttpClient = {
  baseUrl: string;
  request<T = unknown>(route: string, request?: PhisHttpRequest): Promise<PhisHttpAnswer<T>>;
};

function createClient(input: {
  peer: string;
  baseUrl: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
}): PhisHttpClient {
  let url: URL;
  try {
    url = new URL(input.baseUrl);
  } catch {
    throw new PhisSiteRefusal(`Not an address of ${input.peer}: ${input.baseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PhisSiteRefusal(`${input.peer}'s address must be an http or https URL: ${input.baseUrl}`);
  }
  const baseUrl = input.baseUrl.replace(/\/+$/u, "");
  return {
    baseUrl,
    async request<T>(route: string, request: PhisHttpRequest = {}) {
      const headers: Record<string, string> = { ...input.headers, accept: "application/json" };
      if (request.json !== undefined) headers["content-type"] = "application/json";
      if (request.contentType) headers["content-type"] = request.contentType;
      const signal = AbortSignal.timeout(request.timeoutMs ?? 120_000);
      const notReachable = (error: unknown) => {
        const cause = (error as { cause?: { message?: string } }).cause?.message;
        return unreachable(`${input.peer} at ${baseUrl} is not reachable: ${cause ?? (error as Error).message}`, error, signal);
      };
      let response: Response;
      try {
        response = await input.fetch(`${baseUrl}${route}`, {
          method: request.method ?? "GET",
          headers,
          body: request.form ?? request.blob ?? (request.json !== undefined ? JSON.stringify(request.json) : undefined),
          // A redirect would carry the keys to wherever it points.
          redirect: "error",
          signal,
        });
      } catch (error) {
        throw notReachable(error);
      }
      // A body that is not JSON is no body; one this process stopped reading is no answer.
      const body = await response.json().catch((error: unknown) => {
        if (signal.aborted) throw notReachable(error);
        return null;
      }) as unknown;
      if (!response.ok && !request.accept?.includes(response.status)) {
        const reason = (body as { error?: unknown } | null)?.error;
        throw new PhisHttpError(
          `${input.peer} answered ${response.status} on ${route}: ${closePhisSentence(typeof reason === "string" ? reason : "no reason given")}`,
          response.status,
          body,
        );
      }
      return { status: response.status, body: body as T };
    },
  };
}

export function createPhisCoreClient(input: {
  apiBaseUrl: string;
  siteKey: string;
  siteToken: string;
  version: string;
  fetch: typeof fetch;
}): PhisHttpClient {
  return createClient({
    peer: "Core",
    baseUrl: input.apiBaseUrl,
    fetch: input.fetch,
    headers: {
      [PHIS_TOKEN_HEADER]: input.siteToken,
      [PHIS_SITE_KEY_HEADER]: input.siteKey,
      "user-agent": `phis-site/${input.version}`,
    },
  });
}

/** `route` is below `/api/site`, e.g. `/cms/export`. The address is loopback: no other caller is accepted. */
export function createPhisSiteClient(input: {
  port: number;
  /** Instead of the loopback address of `port` (`check --url`); never with a member's token. */
  origin?: string;
  siteToken: string;
  memberToken?: string;
  version: string;
  fetch: typeof fetch;
}): PhisHttpClient {
  return createClient({
    peer: "The Site",
    baseUrl: `${input.origin && !input.memberToken ? input.origin.replace(/\/+$/u, "") : `http://127.0.0.1:${input.port}`}/api/site`,
    fetch: input.fetch,
    headers: {
      [PHIS_TOKEN_HEADER]: input.siteToken,
      ...(input.memberToken ? { [PHIS_MEMBER_TOKEN_HEADER]: input.memberToken } : {}),
      "user-agent": `phis-site/${input.version}`,
    },
  });
}
