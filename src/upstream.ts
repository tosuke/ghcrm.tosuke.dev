const UPSTREAM_ORIGIN = "https://ghcr.io";
const UPSTREAM_TOKEN_URL = `${UPSTREAM_ORIGIN}/token`;

const TOKEN_CACHE_NAME = "ghcrm-ghcr-pull-tokens";
// GHCR /token answers with only the `token` field and no expiry metadata, while
// the Docker auth reference defaults such tokens to 60s validity: the fallback
// stays below that default instead of disabling caching.
const TOKEN_DEFAULT_VALIDITY = 60;
const TOKEN_CLOCK_SKEW = 10;

function tokenCacheKey(requestUrl: URL, repo: string): Request {
	// The key stays on the incoming request hostname: other hosts risk different
	// DNS/cache behavior. Only the service and exact scope vary the key.
	return new Request(
		`https://${requestUrl.hostname}/__internal/ghcr-pull-token?service=ghcr.io&scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
	);
}

type FetchedToken = { token: string; expiresIn: unknown; issuedAt: unknown };

function tokenFields(body: unknown): FetchedToken | null {
	if (typeof body !== "object" || body === null) return null;
	const fields = body as Record<string, unknown>;
	const token = fields.token ?? fields.access_token;
	if (typeof token !== "string" || token === "") return null;
	return { token, expiresIn: fields.expires_in, issuedAt: fields.issued_at };
}

function tokenTtlSeconds(fetched: FetchedToken, receiptMs: number): number | null {
	let acquiredAtMs = receiptMs;
	// issued_at arrives as an RFC3339 string when present; other shapes are
	// ignored since guessing their unit could extend validity.
	if (typeof fetched.issuedAt === "string") {
		const parsed = Date.parse(fetched.issuedAt);
		if (Number.isFinite(parsed)) acquiredAtMs = Math.min(parsed, receiptMs);
	}
	const elapsed = Math.max(0, (Date.now() - acquiredAtMs) / 1000);
	// Only a missing expires_in falls back to the spec default; anything else
	// must be a positive number.
	const validity = fetched.expiresIn === undefined ? TOKEN_DEFAULT_VALIDITY : fetched.expiresIn;
	if (typeof validity !== "number" || !Number.isFinite(validity) || validity <= 0) return null;
	const ttl = Math.floor(validity - TOKEN_CLOCK_SKEW - elapsed);
	return ttl >= 1 ? ttl : null;
}

async function readCachedToken(requestUrl: URL, repo: string): Promise<string | null> {
	try {
		const cache = await caches.open(TOKEN_CACHE_NAME);
		const hit = await cache.match(tokenCacheKey(requestUrl, repo));
		if (!hit) return null;
		return tokenFields(await hit.json().catch(() => null))?.token ?? null;
	} catch {
		return null;
	}
}

async function writeCachedToken(
	requestUrl: URL,
	repo: string,
	fetched: FetchedToken,
	receiptMs: number,
): Promise<void> {
	const ttl = tokenTtlSeconds(fetched, receiptMs);
	if (ttl === null) return;
	try {
		const cache = await caches.open(TOKEN_CACHE_NAME);
		await cache.put(
			tokenCacheKey(requestUrl, repo),
			Response.json({ token: fetched.token }, { headers: { "Cache-Control": `max-age=${ttl}` } }),
		);
	} catch {
		// Best effort only.
	}
}

async function evictCachedToken(requestUrl: URL, repo: string): Promise<void> {
	try {
		const cache = await caches.open(TOKEN_CACHE_NAME);
		await cache.delete(tokenCacheKey(requestUrl, repo));
	} catch {
		// Best effort only.
	}
}

function anonymousHeaders(request: Request): Headers {
	const headers = new Headers();
	// Range is intentionally not forwarded: the edge tier strips it and slices full 200s itself, so always fetch full bodies upstream.
	for (const name of [
		"Accept",
		"User-Agent",
		"If-Match",
		"If-None-Match",
		"If-Modified-Since",
		"If-Unmodified-Since",
	]) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	if (!headers.has("User-Agent")) headers.set("User-Agent", "ghcrm-tosuke-dev/1.0");
	return headers;
}

function unavailable(message: string): Response {
	return Response.json(
		{ errors: [{ code: "UNAVAILABLE", message }] },
		{ status: 502, headers: { "Cache-Control": "no-store" } },
	);
}

function unknownRepository(): Response {
	return Response.json(
		{ errors: [{ code: "NAME_UNKNOWN", message: "unknown repository" }] },
		{ status: 404, headers: { "Cache-Control": "no-store" } },
	);
}

export async function fetchUpstreamAnonymous(
	request: Request,
	requestUrl: URL,
	repo: string,
): Promise<Response> {
	const target = `${UPSTREAM_ORIGIN}${requestUrl.pathname}${requestUrl.search}`;
	const headers = anonymousHeaders(request);
	// Redirects follow the runtime default: workerd forwards Authorization same-origin
	// and strips it cross-origin (verified with a local two-origin probe), so blob
	// redirects to storage hosts never receive registry credentials. Excessive or
	// malformed redirects reject the fetch and surface as 502 through onError.
	const cached = await readCachedToken(requestUrl, repo);
	if (cached !== null) {
		headers.set("Authorization", `Bearer ${cached}`);
		const fast = await fetch(target, { method: request.method, headers, redirect: "follow" });
		if (fast.status !== 401 && fast.status !== 403) return fast;
		await fast.body?.cancel();
		await evictCachedToken(requestUrl, repo);
		headers.delete("Authorization");
	}
	const first = await fetch(target, { method: request.method, headers, redirect: "follow" });
	if (first.status !== 401) {
		if (first.status === 403) {
			await first.body?.cancel();
			return unknownRepository();
		}
		return first;
	}
	const challenge = first.headers.get("WWW-Authenticate") ?? "";
	let scope: string | null = null;
	if (/Bearer/i.test(challenge)) {
		const scopes = [...challenge.matchAll(/scope="([^"]+)"/g)].map((match) => match[1]);
		const wanted = `repository:${repo}:pull`;
		scope = scopes.find((candidate) => candidate === wanted) ?? scopes[0] ?? null;
	}
	await first.body?.cancel();
	if (scope === null) return unknownRepository();
	let tokenResponse: Response;
	try {
		tokenResponse = await fetch(
			`${UPSTREAM_TOKEN_URL}?service=ghcr.io&scope=${encodeURIComponent(scope)}`,
			{ headers: { "User-Agent": headers.get("User-Agent") ?? "ghcrm-tosuke-dev/1.0" } },
		);
	} catch {
		return unavailable("token endpoint unreachable");
	}
	const tokenReceivedAtMs = Date.now();
	if (tokenResponse.status === 429 || tokenResponse.status >= 500) {
		await tokenResponse.body?.cancel();
		// Map throttling and outages to 502: they are upstream failures, not missing repositories, so 404 would lie.
		return unavailable("token endpoint unavailable");
	}
	if (!tokenResponse.ok) {
		await tokenResponse.body?.cancel();
		return unknownRepository();
	}
	const fetched = tokenFields(await tokenResponse.json().catch(() => null));
	if (fetched === null) return unknownRepository();
	const cacheable = scope === `repository:${repo}:pull`;
	headers.set("Authorization", `Bearer ${fetched.token}`);
	const retry = await fetch(target, { method: request.method, headers, redirect: "follow" });
	if (retry.status === 401 || retry.status === 403) {
		await retry.body?.cancel();
		return unknownRepository();
	}
	const usable = (retry.status >= 200 && retry.status < 300) || retry.status === 304;
	if (usable && cacheable) await writeCachedToken(requestUrl, repo, fetched, tokenReceivedAtMs);
	return retry;
}
