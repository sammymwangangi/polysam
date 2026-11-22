// Since Nov 3 2026 Polymarket's data-api answers /v2/positions with HTTP 429 when the
// User-Agent is Node's default "node" (curl or any named client still gets 200). The
// Polymarket SDK has no headers option and uses the global fetch, so name the bot on
// data-api requests only. Everything else goes through untouched.
const USER_AGENT = "sammy-trader/0.9.1";
const DATA_API = "://data-api.polymarket.com/";

const g = globalThis as typeof globalThis & { __sammyUserAgent?: boolean };
if (!g.__sammyUserAgent) {
  g.__sammyUserAgent = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.includes(DATA_API)) return realFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("user-agent")) headers.set("user-agent", USER_AGENT);
    return realFetch(input, { ...init, headers });
  };
}

export {};
