const UPSTREAM_ORIGIN = "https://ghcr.io";
const UPSTREAM_TOKEN_URL = `${UPSTREAM_ORIGIN}/token`;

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
	if (tokenResponse.status === 429 || tokenResponse.status >= 500) {
		await tokenResponse.body?.cancel();
		// Map throttling and outages to 502: they are upstream failures, not missing repositories, so 404 would lie.
		return unavailable("token endpoint unavailable");
	}
	if (!tokenResponse.ok) {
		await tokenResponse.body?.cancel();
		return unknownRepository();
	}
	const tokenBody: unknown = await tokenResponse.json().catch(() => null);
	const tokenValue =
		typeof tokenBody === "object" && tokenBody !== null
			? ((tokenBody as Record<string, unknown>).token ??
				(tokenBody as Record<string, unknown>).access_token)
			: undefined;
	if (typeof tokenValue !== "string" || tokenValue === "") return unknownRepository();
	const token = tokenValue;
	headers.set("Authorization", `Bearer ${token}`);
	const retry = await fetch(target, { method: request.method, headers, redirect: "follow" });
	if (retry.status === 401 || retry.status === 403) {
		await retry.body?.cancel();
		return unknownRepository();
	}
	return retry;
}
