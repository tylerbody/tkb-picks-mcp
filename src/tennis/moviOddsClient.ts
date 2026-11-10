import axios, { type AxiosInstance } from "axios";

/**
 * MOVIODDS CLIENT (bet365 odds). ADDED v2.21.0. TENNIS ONLY.
 *
 * This whole folder (src/tennis/) is self-contained on purpose: nothing outside it
 * imports from it except the single register call in src/index.ts, and nothing in it
 * touches SportsGameOdds, ESPN or any other provider. Removing the folder and that one
 * line removes the feature.
 *
 * Read from the provider's docs and OpenAPI spec (moviodds.com/doc, /openapi.json),
 * 2026-11-10:
 *   - Base https://moviodds.com. Auth header X-API-Key (optional; query ?key= is the
 *     WebSocket fallback). Env var MOVIODDS_API_KEY. Without a key, limits are per IP.
 *   - GET /odds?sport=tennis -> { generated_at, server_time, match_count, quote_count,
 *     matches[] }. groups=83,67 limits quotes to the match-winner groups (pre-match
 *     group 83 "To Win Match", in-play group 67). site=com reads the bet365.com board
 *     (default is .com.au).
 *   - Errors are { error: string }. 429 may carry Retry-After and may have an HTML body,
 *     so the status is checked before the body is trusted. 503 raw_busy says to send
 *     gzip and retry after Retry-After.
 *   - GET /history?fi=&group= -> { fixture_id, count, points[] } oldest first.
 */

export const MOVIODDS_BASE = "https://moviodds.com";
/** Match-winner market groups. 83 pre-match ("To Win Match"), 67 in play. */
export const TENNIS_ML_GROUPS = ["83", "67"] as const;

export interface MoviFetchOk<T> {
  ok: true;
  status: number;
  data: T;
  elapsedMs: number;
  retried: boolean;
}
export interface MoviFetchErr {
  ok: false;
  status?: number;
  reason: string;
  elapsedMs: number;
}
export type MoviFetch<T> = MoviFetchOk<T> | MoviFetchErr;

const MAX_RETRY_WAIT_MS = 10_000;

export function parseRetryAfterSeconds(v: unknown): number | null {
  const s = Array.isArray(v) ? v[0] : v;
  if (s === undefined || s === null || s === "") return null;
  const n = Number(String(s).trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export class MoviOddsClient {
  private http: AxiosInstance;
  readonly hasKey: boolean;

  constructor(
    apiKey: string | undefined,
    private sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms)),
    http?: AxiosInstance
  ) {
    this.hasKey = !!(apiKey && apiKey.trim());
    this.http =
      http ??
      axios.create({
        baseURL: MOVIODDS_BASE,
        timeout: 20_000,
        headers: {
          "Accept-Encoding": "gzip",
          Accept: "application/json",
          ...(this.hasKey ? { "X-API-Key": apiKey!.trim() } : {}),
        },
        validateStatus: () => true,
      });
  }

  /** One GET with one retry on 429/503 when the provider asks for a short wait. */
  async get<T>(path: string, params: Record<string, string | number | undefined>): Promise<MoviFetch<T>> {
    const started = Date.now();
    let retried = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await this.http.get(path, { params });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const egress = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|socket hang up|network/i.test(msg);
        return {
          ok: false,
          elapsedMs: Date.now() - started,
          reason: egress
            ? `Could not reach moviodds.com from this server (${msg}). Network/egress failure, not a data problem.`
            : `Request failed: ${msg}`,
        };
      }
      const status = res.status;
      if ((status === 429 || status === 503) && attempt === 0) {
        const wait = parseRetryAfterSeconds(res.headers?.["retry-after"]);
        if (wait !== null && wait * 1000 <= MAX_RETRY_WAIT_MS) {
          retried = true;
          await this.sleep(wait * 1000);
          continue;
        }
      }
      const body = res.data;
      const isObj = body !== null && typeof body === "object" && !Array.isArray(body);
      if (status < 200 || status >= 300) {
        const errText = isObj && typeof (body as { error?: unknown }).error === "string" ? (body as { error: string }).error : null;
        const hint =
          status === 401 || /invalid or revoked/i.test(errText ?? "")
            ? " The MOVIODDS_API_KEY in Render is invalid or revoked: fix it or remove it to fall back to keyless access."
            : status === 429
              ? ` Rate limited${this.hasKey ? "" : " (no key set, so limits are per server IP; add MOVIODDS_API_KEY)"}.`
              : "";
        return { ok: false, status, elapsedMs: Date.now() - started, reason: `MoviOdds HTTP ${status}${errText ? `: ${errText}` : ""}.${hint}` };
      }
      if (!isObj) {
        return { ok: false, status, elapsedMs: Date.now() - started, reason: `MoviOdds returned HTTP ${status} with a non-JSON body.` };
      }
      return { ok: true, status, data: body as T, elapsedMs: Date.now() - started, retried };
    }
    return { ok: false, elapsedMs: Date.now() - started, reason: "MoviOdds still rate limited after one retry." };
  }

  /** The tennis board with only the match-winner groups. */
  tennisBoard(opts: { site: "com" | "com.au"; inPlayOnly?: boolean }) {
    return this.get<unknown>("/odds", {
      sport: "tennis",
      groups: TENNIS_ML_GROUPS.join(","),
      site: opts.site === "com" ? "com" : undefined,
      in_play: opts.inPlayOnly ? "1" : undefined,
    });
  }

  /** Every recorded price change for one match's group, oldest first. */
  history(fi: string, group: string) {
    return this.get<unknown>("/history", { fi, group, limit: 5000 });
  }
}
