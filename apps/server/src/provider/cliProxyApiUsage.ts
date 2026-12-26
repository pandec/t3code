/**
 * CLIProxyAPI gateway usage probe. The driver's own probe sees no subscription
 * behind a gateway, so quota comes from the management API, normalized into the
 * direct providers' payload shapes; this module is the only one that knows
 * gateway shapes.
 */
import type {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceUsageSource,
} from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export const CLIPROXYAPI_USAGE_SOURCE_KIND = "cliproxyapi";
const CLIPROXYAPI_USAGE_PAYLOAD_SOURCE = "cliproxyapi.management";

const AUTH_FAILURE_COOLDOWN_MS = 10 * 60 * 1_000;
const AUTH_FILES_REQUEST_TIMEOUT_MS = 5_000;
/**
 * The coordinator bounds a whole probe at 30 seconds, so a two-wide queue fits
 * pools up to roughly five accounts; past that a uniformly slow gateway loses
 * the snapshot rather than returning a page of timeout rows.
 */
const ACCOUNT_REQUEST_TIMEOUT_MS = 8_000;
const ACCOUNT_REQUEST_CONCURRENCY = 2;

/**
 * The gateway bans a source IP for 30 minutes after five rejected management
 * keys, agent traffic included. Strikes are per origin and process-wide because
 * re-typing a key builds a new probe; a different key still probes immediately
 * until the strike budget, kept well under the gateway's limit, is spent.
 */
const GATEWAY_STRIKE_WINDOW_MS = 30 * 60 * 1_000;
const GATEWAY_STRIKE_BUDGET = 3;

interface GatewayAuthFailureState {
  firstFailureAtMs: number;
  lastFailureAtMs: number;
  lastKey: string;
  count: number;
}

const gatewayAuthFailures = new Map<string, GatewayAuthFailureState>();
// Reserve the remaining strike budget around each probe. Admission is fail-fast:
// a same-origin waiter must not sit inside the refresh coordinator's global
// permit and starve probes for unrelated origins.
const gatewayAuthReservations = new Map<string, number>();

/**
 * The per-IP rejection ban may cover client keys too, and live agent traffic
 * shares the IP. One 401/403 permanently suppresses that origin/key pairing for
 * every client-key request here; a corrected key still probes immediately.
 */
interface ClientKeyState {
  readonly lock: Semaphore.Semaphore;
  rejected: boolean;
}

// Bounded by one entry per (origin, key) ever configured in this process.
const clientKeyStates = new Map<string, ClientKeyState>();

function clientKeyState(origin: string, key: string): ClientKeyState {
  const id = `${origin}\0${key}`;
  const existing = clientKeyStates.get(id);
  if (existing !== undefined) return existing;
  const created: ClientKeyState = {
    lock: Semaphore.makeUnsafe(1),
    rejected: false,
  };
  clientKeyStates.set(id, created);
  return created;
}

/** Test-only: drop the process-wide probe state between cases. */
export function resetCliProxyApiAuthFailuresForTest(): void {
  gatewayAuthFailures.clear();
  gatewayAuthReservations.clear();
  clientKeyStates.clear();
}

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const decodeJsonBody = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface CliProxyApiUsageProbeTarget {
  readonly managementUrl: string;
  readonly managementKey: string;
  readonly clientUrl?: string;
  readonly clientKey?: string;
}

export function cliProxyApiUsageProbeTargetsEqual(
  left: CliProxyApiUsageProbeTarget,
  right: CliProxyApiUsageProbeTarget,
): boolean {
  return (
    left.managementUrl === right.managementUrl &&
    left.managementKey === right.managementKey &&
    left.clientUrl === right.clientUrl &&
    left.clientKey === right.clientKey
  );
}

export type CliProxyApiAccountState = "available" | "disabled" | "cooldown";

export interface CliProxyApiUsageAccount {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly priority: number | null;
  readonly state: CliProxyApiAccountState;
  /**
   * The gateway's stable per-credential identifier, when reported. Joins the
   * account against a thread-account probe's answer, which names accounts by
   * `auth_index` only.
   */
  readonly authIndex?: string;
  readonly planType?: string;
  /**
   * Account usage in the same payload shape the matching direct provider
   * reports (`{ source: "claude.usage-api", rateLimits }` for Claude, the
   * rate-limit window shape for Codex), or null when this account's upstream
   * probe failed or the provider has no known usage endpoint.
   */
  readonly usage: unknown;
  readonly error?: string;
}

export interface CliProxyApiUsagePayload {
  readonly source: typeof CLIPROXYAPI_USAGE_PAYLOAD_SOURCE;
  readonly accounts: ReadonlyArray<CliProxyApiUsageAccount>;
  readonly modelProviders?: Readonly<Record<string, string>>;
}

class CliProxyApiAuthRejectedError extends Schema.TaggedError<CliProxyApiAuthRejectedError>()(
  "CliProxyApiAuthRejectedError",
  { status: Schema.Number, count: Schema.Number },
) {
  override get message(): string {
    return `CLIProxyAPI management authentication rejected (HTTP ${this.status}).`;
  }
}

class CliProxyApiRequestFailedError extends Schema.TaggedError<CliProxyApiRequestFailedError>()(
  "CliProxyApiRequestFailedError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

const isCliProxyApiAuthRejectedError = Schema.is(CliProxyApiAuthRejectedError);
const isCliProxyApiRequestFailedError = Schema.is(CliProxyApiRequestFailedError);

/**
 * Why a pool probe produced no snapshot. `detail` is a complete sentence safe
 * to show a user verbatim (the refresh coordinator reports it as the failure
 * reason).
 */
export class CliProxyApiUsageProbeError extends Schema.TaggedError<CliProxyApiUsageProbeError>()(
  "CliProxyApiUsageProbeError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The envelope fields the probe target derives from. */
export interface CliProxyApiUsageEnvelope {
  readonly environment?: ProviderInstanceEnvironment | undefined;
  readonly usageSource?: ProviderInstanceUsageSource | undefined;
}

/**
 * Resolve the probe target from an instance envelope. The management API
 * shares the gateway's origin, so when `managementUrl` is not set explicitly
 * the instance's Anthropic- or OpenAI-compatible base URL supplies it.
 */
export function resolveCliProxyApiUsageProbeTarget(
  envelope: CliProxyApiUsageEnvelope,
  preferredDriver?: ProviderDriverKind | null,
): CliProxyApiUsageProbeTarget | null {
  const usageSource = envelope.usageSource;
  if (usageSource?.kind !== CLIPROXYAPI_USAGE_SOURCE_KIND) return null;
  if (usageSource.managementKey.length === 0) return null;

  const origin = (value: string | undefined): string | null => {
    if (!value) return null;
    try {
      return new URL(value).origin;
    } catch {
      return null;
    }
  };
  const environmentValue = (name: string): string | undefined => {
    const value = envelope.environment?.find((variable) => variable.name === name)?.value;
    return typeof value === "string" ? value : undefined;
  };
  const anthropicClient = {
    url: origin(environmentValue("ANTHROPIC_BASE_URL")),
    key: environmentValue("ANTHROPIC_AUTH_TOKEN"),
  };
  const openAiClient = {
    url: origin(environmentValue("OPENAI_BASE_URL")),
    key: environmentValue("OPENAI_API_KEY"),
  };
  const clients =
    preferredDriver === "codex" ? [openAiClient, anthropicClient] : [anthropicClient, openAiClient];
  const client = clients.find((candidate) => candidate.url !== null && candidate.key);
  const explicitManagementUrl = origin(usageSource.managementUrl);
  if (usageSource.managementUrl !== undefined && explicitManagementUrl === null) return null;
  const managementUrl =
    explicitManagementUrl ??
    client?.url ??
    clients.find((candidate) => candidate.url !== null)?.url;
  if (!managementUrl) return null;
  const base = { managementUrl, managementKey: usageSource.managementKey };
  return client?.url && client.key
    ? { ...base, clientUrl: client.url, clientKey: client.key }
    : base;
}

interface AuthFileEntry {
  readonly authIndex: string;
  readonly account: Omit<CliProxyApiUsageAccount, "usage" | "error">;
}

function parseAuthFiles(payload: unknown): AuthFileEntry[] {
  const files = asRecord(payload)?.files;
  if (!Array.isArray(files)) return [];
  const entries: AuthFileEntry[] = [];
  for (const [index, value] of files.entries()) {
    const file = asRecord(value);
    if (!file) continue;
    const authIndex = asString(file.auth_index) ?? asFiniteNumber(file.auth_index)?.toString();
    const name = asString(file.name);
    const label = asString(file.label) ?? asString(file.email) ?? name ?? `Account ${index + 1}`;
    entries.push({
      authIndex: authIndex ?? "",
      account: {
        id: name ?? authIndex ?? `account-${index}`,
        label,
        provider: asString(file.provider) ?? "unknown",
        ...(authIndex !== undefined ? { authIndex } : {}),
        priority: asFiniteNumber(file.priority),
        state:
          file.disabled === true
            ? "disabled"
            : file.unavailable === true
              ? "cooldown"
              : "available",
      },
    });
  }
  return entries;
}

function parseModelProviders(payload: unknown): Record<string, string> | null {
  const models = asRecord(payload)?.data;
  if (!Array.isArray(models)) return null;
  const providers: Record<string, string> = {};
  for (const value of models) {
    const model = asRecord(value);
    const id = asString(model?.id);
    const ownedBy = asString(model?.owned_by);
    if (id === null) continue;
    if (ownedBy === "anthropic") providers[id] = "claude";
    if (ownedBy === "openai") providers[id] = "codex";
  }
  return Object.keys(providers).length > 0 ? providers : null;
}

/**
 * Translate `wham/usage` into the Codex app-server's rate-limit window shape.
 * `additional_rate_limits` are dropped for parity with direct Codex instances.
 */
function translateCodexUsage(
  body: Record<string, unknown>,
  receivedAtMs: number,
): {
  readonly usage: unknown;
  readonly planType: string | null;
} {
  const rateLimit = asRecord(body.rate_limit);
  const translateWindow = (value: unknown): Record<string, unknown> | undefined => {
    const window = asRecord(value);
    if (!window) return undefined;
    const usedPercent = asFiniteNumber(window.used_percent);
    if (usedPercent === null) return undefined;
    const windowSeconds = asFiniteNumber(window.limit_window_seconds);
    const delay = asFiniteNumber(window.reset_after_seconds);
    const resetsAt =
      asFiniteNumber(window.reset_at) ??
      (delay !== null && Number.isSafeInteger(delay) && delay > 0
        ? receivedAtMs / 1000 + delay
        : null);
    return {
      usedPercent,
      ...(windowSeconds !== null ? { windowDurationMins: Math.round(windowSeconds / 60) } : {}),
      ...(resetsAt !== null ? { resetsAt } : {}),
    };
  };
  const primary = translateWindow(rateLimit?.primary_window);
  const secondary = translateWindow(rateLimit?.secondary_window);
  return {
    usage: {
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
    },
    planType: asString(body.plan_type),
  };
}

interface UpstreamUsageRequest {
  readonly url: string;
  readonly header: Record<string, string>;
}

function upstreamUsageRequest(provider: string): UpstreamUsageRequest | null {
  switch (provider) {
    case "claude":
      return {
        url: CLAUDE_USAGE_URL,
        header: {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "anthropic-beta": "oauth-2025-04-20",
          // The OAuth usage endpoint can return 429 without a Claude Code user agent.
          "User-Agent": "claude-code/2.1.273",
        },
      };
    case "codex":
      return {
        url: CODEX_USAGE_URL,
        header: {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "User-Agent": "codex_cli_rs/0.104.0",
        },
      };
    default:
      return null;
  }
}

/**
 * Resolves to the instance's usage payload, or undefined while the process-wide
 * gateway auth-failure cooldown is active.
 */
export function makeCliProxyApiUsageProbe(
  target: CliProxyApiUsageProbeTarget,
): () => Effect.Effect<unknown | undefined, CliProxyApiUsageProbeError, HttpClient.HttpClient> {
  const pausedRequestError = () =>
    new CliProxyApiUsageProbeError({
      detail:
        "The gateway rejected the management key earlier, or another probe is already " +
        "using the remaining rejection budget. Probes are paused to avoid the gateway's " +
        "30-minute IP ban. Fix the key or wait for the pause to lapse.",
    });

  const reserveManagementRequest = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.suspend(() => {
      const failures = gatewayAuthFailures.get(target.managementUrl);
      if (failures !== undefined && now - failures.firstFailureAtMs >= GATEWAY_STRIKE_WINDOW_MS) {
        gatewayAuthFailures.delete(target.managementUrl);
      }
      const current = gatewayAuthFailures.get(target.managementUrl);
      const reservations = gatewayAuthReservations.get(target.managementUrl) ?? 0;
      if (
        (current?.count ?? 0) + reservations >= GATEWAY_STRIKE_BUDGET ||
        (current !== undefined &&
          current.lastKey === target.managementKey &&
          now - current.lastFailureAtMs < AUTH_FAILURE_COOLDOWN_MS)
      ) {
        return Effect.fail(pausedRequestError());
      }
      gatewayAuthReservations.set(target.managementUrl, reservations + 1);
      return Effect.void;
    });
  });

  const releaseManagementRequest = Effect.sync(() => {
    const reservations = gatewayAuthReservations.get(target.managementUrl) ?? 0;
    if (reservations <= 1) {
      gatewayAuthReservations.delete(target.managementUrl);
    } else {
      gatewayAuthReservations.set(target.managementUrl, reservations - 1);
    }
  });

  const managementRequest: (
    request: HttpClientRequest.HttpClientRequest,
    timeoutMs: number,
  ) => Effect.Effect<
    unknown,
    CliProxyApiAuthRejectedError | CliProxyApiRequestFailedError,
    HttpClient.HttpClient
  > = Effect.fn("CliProxyApiUsage.managementRequest")(
    function* (request: HttpClientRequest.HttpClientRequest, _timeoutMs: number) {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.execute(
        request.pipe(
          HttpClientRequest.setHeader("Authorization", `Bearer ${target.managementKey}`),
        ),
      );
      if (response.status === 401 || response.status === 403) {
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const failedAtMs = yield* Clock.currentTimeMillis;
            const count = yield* Effect.sync(() => {
              const previous = gatewayAuthFailures.get(target.managementUrl);
              const withinWindow =
                previous !== undefined &&
                failedAtMs - previous.firstFailureAtMs < GATEWAY_STRIKE_WINDOW_MS;
              const nextCount = withinWindow ? previous.count + 1 : 1;
              gatewayAuthFailures.set(target.managementUrl, {
                firstFailureAtMs: withinWindow ? previous.firstFailureAtMs : failedAtMs,
                lastFailureAtMs: failedAtMs,
                lastKey: target.managementKey,
                count: nextCount,
              });
              return nextCount;
            });
            return yield* new CliProxyApiAuthRejectedError({
              status: response.status,
              count,
            });
          }),
        );
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new CliProxyApiRequestFailedError({
          detail: `CLIProxyAPI management request failed (HTTP ${response.status}).`,
        });
      }
      return yield* response.json.pipe(
        Effect.mapError(
          (cause) =>
            new CliProxyApiRequestFailedError({
              detail: "CLIProxyAPI management response was not JSON.",
              cause,
            }),
        ),
      );
      // The timeout wraps the body read too: `execute` resolves at headers, so
      // a gateway that stalls mid-body would otherwise escape the budget and
      // let the coordinator's own 30s deadline discard the whole snapshot.
    },
    (effect, _request, timeoutMs) => Effect.timeout(effect, timeoutMs),
    Effect.mapError((cause) =>
      isCliProxyApiAuthRejectedError(cause) || isCliProxyApiRequestFailedError(cause)
        ? cause
        : new CliProxyApiRequestFailedError({
            detail: "CLIProxyAPI management request failed.",
            cause,
          }),
    ),
  );

  const modelProvidersEffect = (() => {
    const { clientUrl, clientKey } = target;
    if (clientUrl === undefined || clientKey === undefined) return Effect.succeed(null);
    const state = clientKeyState(clientUrl, clientKey);
    return state.lock.withPermits(1)(
      Effect.suspend(() => {
        if (state.rejected) return Effect.succeed(null);
        return Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const response = yield* client.execute(
            HttpClientRequest.get(`${clientUrl}/v1/models`).pipe(
              HttpClientRequest.setHeader("Authorization", `Bearer ${clientKey}`),
            ),
          );
          if (response.status === 401 || response.status === 403) {
            state.rejected = true;
            return null;
          }
          if (response.status < 200 || response.status >= 300) return null;
          return parseModelProviders(yield* response.json);
        }).pipe(
          Effect.timeout(AUTH_FILES_REQUEST_TIMEOUT_MS),
          Effect.orElseSucceed(() => null),
        );
      }),
    );
  })();

  const probeAccount = Effect.fn("CliProxyApiUsage.probeAccount")(function* (
    entry: AuthFileEntry,
    timeoutMs: number,
  ) {
    const failed = (error: string): CliProxyApiUsageAccount => ({
      ...entry.account,
      usage: null,
      error,
    });

    const request = upstreamUsageRequest(entry.account.provider);
    if (!request) {
      return { ...entry.account, usage: null } satisfies CliProxyApiUsageAccount;
    }
    if (entry.authIndex.length === 0) {
      return failed("Gateway account has no auth index.");
    }
    // Auth rejection aborts the whole probe (ban-strike budget); any other
    // per-account failure degrades to an error row instead.
    const result = yield* managementRequest(
      HttpClientRequest.post(`${target.managementUrl}/v8/management/requests/api-call`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          auth_index: entry.authIndex,
          method: "GET",
          url: request.url,
          header: request.header,
        }),
      ),
      timeoutMs,
    ).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.catchTags({
        CliProxyApiRequestFailedError: (error) =>
          Effect.succeed({ ok: false as const, message: error.detail }),
      }),
    );
    if (!result.ok) {
      return failed(result.message);
    }

    const call = asRecord(result.value);
    const statusCode = asFiniteNumber(call?.status_code);
    const bodyText = asString(call?.body);
    if (statusCode !== 200 || bodyText === null) {
      return failed(`Upstream usage read failed (HTTP ${statusCode ?? "unknown"}).`);
    }
    const body = asRecord(yield* decodeJsonBody(bodyText).pipe(Effect.orElseSucceed(() => null)));
    if (!body) {
      return failed("Upstream usage body was not JSON.");
    }

    if (entry.account.provider === "codex") {
      const translated = translateCodexUsage(body, yield* Clock.currentTimeMillis);
      if (Object.keys(asRecord(translated.usage) ?? {}).length === 0) {
        return failed("Upstream usage body had no rate-limit windows.");
      }
      return {
        ...entry.account,
        usage: translated.usage,
        ...(translated.planType !== null ? { planType: translated.planType } : {}),
      } satisfies CliProxyApiUsageAccount;
    }
    if (Object.keys(body).length === 0) {
      return failed("Upstream usage body had no rate-limit data.");
    }
    return {
      ...entry.account,
      usage: { source: "claude.usage-api", rateLimits: body },
    } satisfies CliProxyApiUsageAccount;
  });

  const probe = Effect.acquireUseRelease(
    reserveManagementRequest,
    () =>
      Effect.gen(function* () {
        const modelProvidersFiber = yield* modelProvidersEffect.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const authFiles = yield* managementRequest(
          HttpClientRequest.get(`${target.managementUrl}/v8/management/credentials`),
          AUTH_FILES_REQUEST_TIMEOUT_MS,
        );
        const entries = parseAuthFiles(authFiles);
        if (entries.length === 0) {
          return undefined;
        }

        const accounts = yield* Effect.forEach(
          entries,
          (entry) => probeAccount(entry, ACCOUNT_REQUEST_TIMEOUT_MS),
          { concurrency: ACCOUNT_REQUEST_CONCURRENCY },
        );
        const modelProviders = yield* Fiber.join(modelProvidersFiber);
        const payload: CliProxyApiUsagePayload = {
          source: CLIPROXYAPI_USAGE_PAYLOAD_SOURCE,
          accounts,
          ...(modelProviders !== null ? { modelProviders } : {}),
        };
        return payload as unknown;
      }),
    () => releaseManagementRequest,
  ).pipe(
    Effect.catchTags({
      CliProxyApiAuthRejectedError: (error) =>
        Effect.fail(
          new CliProxyApiUsageProbeError({
            detail:
              `${error.message} ` +
              (error.count >= GATEWAY_STRIKE_BUDGET
                ? `This gateway has now been refused ${error.count} times; probes stop until the ` +
                  `${Math.round(GATEWAY_STRIKE_WINDOW_MS / 60_000)}-minute window elapses.`
                : `Retrying with the same key is paused for ` +
                  `${Math.round(AUTH_FAILURE_COOLDOWN_MS / 60_000)} minutes.`) +
              " Repeated rejected management keys trigger the gateway's 30-minute IP ban.",
            cause: error,
          }),
        ),
      CliProxyApiRequestFailedError: (error) =>
        Effect.fail(
          new CliProxyApiUsageProbeError({
            detail: error.detail,
            cause: error.cause,
          }),
        ),
    }),
  );

  return () => probe;
}

/**
 * `X-CPA-TRACE-ID` is `<yyyymmddhhmmss>-<auth_index>-<request id>`; the middle
 * segment names the credential the gateway selected for the request. The
 * greedy group keeps a hyphenated auth index intact because the request id
 * carries no hyphens.
 */
export function parseCliProxyApiTraceAuthIndex(value: string): string | null {
  const match = /^\d{14}-(.+)-[^-]+$/.exec(value.trim());
  return match?.[1] ?? null;
}

export interface CliProxyApiSessionAccountProbeInput {
  /** The provider session id the gateway keys affinity on (a Claude session UUID). */
  readonly sessionId: string;
  /** Bindings are per (session, model); probe the model the thread runs. */
  readonly model: string;
}

const SESSION_ACCOUNT_REQUEST_TIMEOUT_MS = 5_000;

/**
 * Reads a session's bound account via `count_tokens`, which spends no quota and
 * reports the credential in `X-CPA-TRACE-ID`. It creates or refreshes the
 * binding, so probe on demand, never on a timer, or an idle session stays
 * pinned. Every failure answers null.
 */
export function probeCliProxyApiSessionAccount(
  target: CliProxyApiUsageProbeTarget,
  input: CliProxyApiSessionAccountProbeInput,
): Effect.Effect<string | null, never, HttpClient.HttpClient> {
  const { clientUrl, clientKey } = target;
  if (clientUrl === undefined || clientKey === undefined) return Effect.succeed(null);
  const state = clientKeyState(clientUrl, clientKey);
  // The lock is the same single-flight the catalog fetch takes: without it,
  // concurrent probes for different threads could each spend a gateway
  // rejection strike before the first one latches `rejected`.
  return state.lock.withPermits(1)(
    Effect.suspend(() => {
      if (state.rejected) return Effect.succeed(null);
      return Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.post(`${clientUrl}/v1/messages/count_tokens`).pipe(
            HttpClientRequest.setHeader("Authorization", `Bearer ${clientKey}`),
            HttpClientRequest.setHeader("anthropic-version", "2023-06-01"),
            HttpClientRequest.bodyJsonUnsafe({
              model: input.model,
              messages: [{ role: "user", content: "." }],
              // Claude Code carries its session id as a `_session_<uuid>` suffix
              // in `metadata.user_id`; the gateway extracts that suffix as its
              // affinity key, so this probe lands on the session's binding.
              metadata: { user_id: `t3_session_${input.sessionId}` },
            }),
          ),
        );
        const trace = response.headers["x-cpa-trace-id"];
        if (response.status === 401 || response.status === 403) {
          // A trace id means the upstream rejected a stale pooled token, which
          // must not silence this client key; only a gateway refusal (no trace
          // id) latches.
          if (typeof trace !== "string") {
            state.rejected = true;
          }
          return null;
        }
        if (response.status < 200 || response.status >= 300) return null;
        return typeof trace === "string" ? parseCliProxyApiTraceAuthIndex(trace) : null;
      }).pipe(
        Effect.timeout(SESSION_ACCOUNT_REQUEST_TIMEOUT_MS),
        Effect.orElseSucceed(() => null),
      );
    }),
  );
}
