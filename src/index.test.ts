import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import app from "./index.ts";

// Test mirror of the token-cache key in src/upstream.ts, for seeding and inspection.
const TEST_HOST = "mirror.example";
const TOKEN_CACHE_NAME = "ghcrm-ghcr-pull-tokens";

function tokenCacheKeyForTest(hostname: string, repo: string): Request {
	return new Request(
		`https://${hostname}/__internal/ghcr-pull-token?service=ghcr.io&scope=${encodeURIComponent(`repository:${repo}:pull`)}`,
	);
}

async function cachedTokenMaxAge(hostname: string, repo: string): Promise<number | null> {
	const cache = await caches.open("ghcrm-ghcr-pull-tokens");
	const hit = await cache.match(tokenCacheKeyForTest(hostname, repo));
	if (!hit) return null;
	const match = (hit.headers.get("Cache-Control") ?? "").match(/max-age=(\d+)/);
	return match ? Number(match[1]) : null;
}

it("serves a landing page on /", async () => {
	const response = await exports.default.fetch("https://example.com/");
	expect(response.status).toBe(200);
	expect(await response.text()).toContain("ghcrm.tosuke.dev");
});

it("serves the OCI probe locally without a token", async () => {
	const response = await exports.default.fetch("https://example.com/v2/");
	expect(response.status).toBe(200);
	expect(response.headers.get("Docker-Distribution-Api-Version")).toBe("registry/2.0");
});

it("answers HEAD probes like GET with no body", async () => {
	const response = await exports.default.fetch("https://example.com/v2/", { method: "HEAD" });
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("");
});

it("rejects pushes on a pull-only mirror", async () => {
	const response = await exports.default.fetch("https://example.com/v2/foo/bar/blobs/uploads/", {
		method: "POST",
	});
	expect(response.status).toBe(403);
	expect(await response.json()).toEqual({
		errors: [{ code: "DENIED", message: "public pull mirror only" }],
	});
});

it("rejects Basic auth to stay public-only", async () => {
	const response = await exports.default.fetch("https://example.com/v2/", {
		headers: { Authorization: "Basic cGF0" },
	});
	expect(response.status).toBe(403);
});

it("does not relay the upstream token endpoint", async () => {
	const response = await exports.default.fetch(
		"https://example.com/token?service=ghcr.io&scope=repository:foo:bar:pull",
	);
	expect(response.status).toBe(404);
});

it("returns 404 for unknown paths", async () => {
	const response = await exports.default.fetch("https://example.com/not-registry");
	expect(response.status).toBe(404);
});

type SeenRequest = { url: string; authorization: string | null; range: string | null };

afterEach(() => {
	vi.restoreAllMocks();
});

function stubFetch(respond: (url: URL, headers: Headers) => Response | Promise<Response>) {
	// The inner mock records a frozen Request per call: Vitest holds raw call args
	// by reference, but production reuses one Headers object across the exchange
	// and mutates it afterwards, so only a call-time snapshot stays faithful.
	const upstream = vi.fn((request: Request) => respond(new URL(request.url), request.headers));
	vi.spyOn(globalThis, "fetch").mockImplementation((async (
		input: RequestInfo | URL,
		init?: RequestInit,
	) => {
		const effective = new Request(input instanceof URL ? input.href : input, init);
		const url = new URL(effective.url);
		// Every recorded upstream call targets GHCR; anything else is a fixture bug.
		expect(url.origin).toBe("https://ghcr.io");
		return upstream(new Request(effective));
	}) as typeof fetch);
	return upstream;
}

function seenRequests(spy: ReturnType<typeof stubFetch>): SeenRequest[] {
	return spy.mock.calls.map(([request]) => {
		const url = new URL(request.url);
		return {
			url: url.pathname + url.search,
			authorization: request.headers.get("Authorization"),
			range: request.headers.get("Range"),
		};
	});
}

async function stubFakeUpstream(
	repo: string,
	routes: Record<string, { status?: number; headers?: Record<string, string>; body?: string }>,
) {
	// Fixture repos are reused across tests, so each run starts with a cold cache.
	const tokenCache = await caches.open(TOKEN_CACHE_NAME);
	await tokenCache.delete(tokenCacheKeyForTest(TEST_HOST, repo));
	const challenge = `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${repo}:pull"`;
	return stubFetch((url, headers) => {
		if (url.pathname === "/token") return Response.json({ token: "tok" });
		if (headers.get("Authorization") === null) {
			return new Response("unauthorized", {
				status: 401,
				headers: { "WWW-Authenticate": challenge },
			});
		}
		const route = routes[url.pathname + url.search] ?? routes[url.pathname];
		if (route === undefined)
			return Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 });
		const nullBody = route.status === 204 || route.status === 304;
		return new Response(route.body ?? (nullBody ? null : ""), {
			status: route.status ?? 200,
			headers: route.headers,
		});
	});
}

it("pulls a blob through the anonymous token exchange", async () => {
	const spy = await stubFakeUpstream("a/b", {
		"/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" }, body: "BLOB" },
	});
	const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc");
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("BLOB");
	expect(response.headers.get("Docker-Content-Digest")).toBe("sha256:abc");
	expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000");
	expect(response.headers.get("Vary")).toBe(null);
	expect(seenRequests(spy).map((call) => call.authorization)).toEqual([null, null, "Bearer tok"]);
});

it("caches tag manifests briefly and digests for a year", async () => {
	await stubFakeUpstream("a/b", {
		"/v2/a/b/manifests/latest": { headers: { "Content-Type": "application/json" }, body: "{}" },
		"/v2/a/b/manifests/sha256:abc": {
			headers: { "Content-Type": "application/json" },
			body: "{}",
		},
	});
	const tag = await app.request("https://mirror.example/v2/a/b/manifests/latest", {
		headers: { Accept: "application/vnd.oci.image.index.v1+json" },
	});
	expect(tag.headers.get("Cache-Control")).toBe("public, max-age=300");
	expect(tag.headers.get("Vary")).toBe("Accept");
	const digest = await app.request("https://mirror.example/v2/a/b/manifests/sha256:abc", {
		headers: { Accept: "application/vnd.oci.image.index.v1+json" },
	});
	expect(digest.headers.get("Cache-Control")).toBe("public, max-age=31536000");
});

it("merges Accept into an upstream Vary instead of replacing it", async () => {
	await stubFakeUpstream("a/b", {
		"/v2/a/b/manifests/latest": {
			headers: { Vary: "Accept-Encoding" },
			body: "{}",
		},
	});
	const response = await app.request("https://mirror.example/v2/a/b/manifests/latest");
	expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
});

it("relativizes paginated tag links and caches tags briefly", async () => {
	await stubFakeUpstream("a/b", {
		"/v2/a/b/tags/list": {
			headers: { Link: '</v2/a/tags/list?n=1>; rel="next"' },
			body: "{}",
		},
	});
	const response = await app.request("https://mirror.example/v2/a/b/tags/list?n=2");
	expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
	await stubFakeUpstream("a", {
		"/v2/a/tags/list": {
			headers: { Link: '<https://ghcr.io/v2/a/tags/list?n=1>; rel="next"' },
			body: "{}",
		},
	});
	const relativized = await app.request("https://mirror.example/v2/a/tags/list");
	expect(relativized.headers.get("Link")).toBe('</v2/a/tags/list?n=1>; rel="next"');
});

it("marks proxied upstream errors no-store", async () => {
	await stubFakeUpstream("a/b", {
		"/v2/a/b/manifests/latest": { status: 404, headers: { "Cache-Control": "public" } },
	});
	const response = await app.request("https://mirror.example/v2/a/b/manifests/latest");
	expect(response.status).toBe(404);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
});

it("passes conditional requests through without caching", async () => {
	const spy = await stubFakeUpstream("a/b", {
		"/v2/a/b/blobs/sha256:abc": { status: 304, headers: {} },
	});
	const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
		headers: { "If-None-Match": '"sha256:abc"' },
	});
	expect(response.status).toBe(304);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const resourceCalls = spy.mock.calls
		.map(([request]) => request)
		.filter((request) => !new URL(request.url).pathname.startsWith("/token"));
	expect(resourceCalls.at(-1)?.headers.get("If-None-Match")).toBe('"sha256:abc"');
});

it("fetches full bodies for Range requests and ignores the range upstream", async () => {
	const spy = await stubFakeUpstream("a/b", {
		"/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" }, body: "BLOB" },
	});
	const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
		headers: { Range: "bytes=0-1" },
	});
	expect(response.status).toBe(200);
	expect(await response.text()).toBe("BLOB");
	for (const call of seenRequests(spy)) expect(call.range).toBe(null);
});

it("answers blob HEAD without a body", async () => {
	await stubFakeUpstream("a/b", {
		"/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" } },
	});
	const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
		method: "HEAD",
	});
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.text()).toBe("");
});

it("rejects client Bearer tokens before touching the upstream", async () => {
	const spy = await stubFakeUpstream("a/b", {});
	const response = await app.request("https://mirror.example/v2/a/b/manifests/latest", {
		headers: { Authorization: "Bearer client-supplied" },
	});
	expect(response.status).toBe(403);
	expect(seenRequests(spy)).toEqual([]);
});

type TokenControls = {
	tokenJsonForScope: (scope: string) => unknown;
	challengeForRepo: (repo: string) => string;
	staleStatus: 401 | 403;
	acceptAuth: (repo: string, authorization: string | null) => boolean;
	authenticatedStatus: number;
};

function stubTokenUpstream(init?: Partial<TokenControls>): {
	spy: ReturnType<typeof stubFetch>;
	controls: TokenControls;
} {
	const controls: TokenControls = {
		tokenJsonForScope: (scope) => ({ token: `tok-for-${scope}` }),
		challengeForRepo: (repo) =>
			`Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${repo}:pull"`,
		staleStatus: 401,
		acceptAuth: (repo, authorization) => authorization === `Bearer tok-for-repository:${repo}:pull`,
		authenticatedStatus: 200,
		...init,
	};
	const spy = stubFetch((url, headers) => {
		const authorization = headers.get("Authorization");
		if (url.pathname === "/token") {
			const scope = url.searchParams.get("scope") ?? "";
			return Response.json(controls.tokenJsonForScope(scope) as Record<string, unknown>);
		}
		const repo = url.pathname.match(/^\/v2\/(.+)\/(?:blobs|manifests|tags)(?:\/|$)/)?.[1] ?? null;
		if (repo === null)
			return Response.json({ errors: [{ code: "NAME_UNKNOWN" }] }, { status: 404 });
		if (!controls.acceptAuth(repo, authorization)) {
			if (authorization === null) {
				return new Response("unauthorized", {
					status: 401,
					headers: { "WWW-Authenticate": controls.challengeForRepo(repo) },
				});
			}
			return new Response("rejected", { status: controls.staleStatus });
		}
		return new Response("OK", { status: controls.authenticatedStatus });
	});
	return { spy, controls };
}

describe("pull token cache reuse", () => {
	it("reuses cached pull tokens per repository across resources", async () => {
		const { spy } = stubTokenUpstream();
		expect((await app.request("https://mirror.example/v2/iso-a/manifests/latest")).status).toBe(
			200,
		);
		const beforeB = spy.mock.calls.length;
		expect((await app.request("https://mirror.example/v2/iso-b/blobs/sha256:bbb")).status).toBe(
			200,
		);
		expect(
			seenRequests(spy)
				.slice(beforeB)
				.filter((call) => !call.url.startsWith("/token")),
		).toEqual([
			expect.objectContaining({
				url: "/v2/iso-b/blobs/sha256:bbb",
				authorization: null,
			}),
			expect.objectContaining({
				url: "/v2/iso-b/blobs/sha256:bbb",
				authorization: "Bearer tok-for-repository:iso-b:pull",
			}),
		]);
		const beforeWarm = spy.mock.calls.length;
		const cached = await app.request("https://mirror.example/v2/iso-a/blobs/sha256:aaa");
		expect(cached.status).toBe(200);
		expect(seenRequests(spy).slice(beforeWarm)).toEqual([
			expect.objectContaining({
				url: "/v2/iso-a/blobs/sha256:aaa",
				authorization: "Bearer tok-for-repository:iso-a:pull",
			}),
		]);
	});

	it("caches access_token responses without expiry metadata", async () => {
		const { spy } = stubTokenUpstream({
			tokenJsonForScope: (scope) => ({ access_token: `acc-for-${scope}` }),
			acceptAuth: (repo, authorization) =>
				authorization === `Bearer acc-for-repository:${repo}:pull`,
		});
		expect((await app.request("https://mirror.example/v2/acc-shape/blobs/sha256:aaa")).status).toBe(
			200,
		);
		expect((await app.request("https://mirror.example/v2/acc-shape/blobs/sha256:aaa")).status).toBe(
			200,
		);
		expect(seenRequests(spy).filter((call) => call.url.startsWith("/token"))).toHaveLength(1);
	});
});

describe("pull token cache recovery", () => {
	it.each([401, 403] as const)(
		"renews a rejected pull token after %i and reuses the replacement",
		async (staleStatus) => {
			const { spy, controls } = stubTokenUpstream();
			const repo = `stale-${staleStatus}`;
			const path = `/v2/${repo}/blobs/sha256:aaa`;
			const staleToken = `Bearer tok-for-repository:${repo}:pull`;
			const freshToken = `Bearer tok-fresh-${staleStatus}`;
			expect((await app.request(`https://mirror.example${path}`)).status).toBe(200);
			controls.staleStatus = staleStatus;
			controls.tokenJsonForScope = () => ({ token: `tok-fresh-${staleStatus}` });
			controls.acceptAuth = (_repo, authorization) => authorization === freshToken;
			const beforeRenew = spy.mock.calls.length;
			expect((await app.request(`https://mirror.example${path}`)).status).toBe(200);
			const renewCalls = seenRequests(spy).slice(beforeRenew);
			expect(renewCalls[0]).toMatchObject({ url: path, authorization: staleToken });
			expect(renewCalls.filter((call) => call.url.startsWith("/token"))).toHaveLength(1);
			expect(renewCalls.at(-1)).toMatchObject({ url: path, authorization: freshToken });
			const beforeReuse = spy.mock.calls.length;
			expect((await app.request(`https://mirror.example${path}`)).status).toBe(200);
			expect(seenRequests(spy).slice(beforeReuse)).toEqual([
				expect.objectContaining({ url: path, authorization: freshToken }),
			]);
		},
	);

	it("treats corrupt token cache entries as a miss", async () => {
		const cache = await caches.open(TOKEN_CACHE_NAME);
		const key = tokenCacheKeyForTest(TEST_HOST, "corrupt-entry");
		await cache.put(key, new Response("not-json", { headers: { "Cache-Control": "max-age=60" } }));
		const stored = await cache.match(key);
		expect(stored).not.toBeUndefined();
		await expect(stored?.json()).rejects.toThrow();
		const { spy } = stubTokenUpstream();
		const response = await app.request("https://mirror.example/v2/corrupt-entry/blobs/sha256:aaa");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("OK");
		expect(seenRequests(spy).filter((call) => call.url.startsWith("/token"))).toHaveLength(1);
	});
});

describe("pull token cache eligibility", () => {
	it("keeps serving unmatched-scope fallback without caching it", async () => {
		const { spy } = stubTokenUpstream({
			challengeForRepo: () =>
				`Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:scope-fallback-other:pull"`,
			acceptAuth: (_repo, authorization) =>
				authorization === "Bearer tok-for-repository:scope-fallback-other:pull",
		});
		const url = "https://mirror.example/v2/scope-fallback/blobs/sha256:aaa";
		for (let pull = 0; pull < 2; pull++) {
			const beforePull = spy.mock.calls.length;
			expect((await app.request(url)).status).toBe(200);
			const tokenCalls = seenRequests(spy)
				.slice(beforePull)
				.filter((call) => call.url.startsWith("/token"));
			expect(tokenCalls).toHaveLength(1);
			expect(new URL(tokenCalls[0]?.url ?? "", "https://ghcr.io").searchParams.get("scope")).toBe(
				"repository:scope-fallback-other:pull",
			);
		}
		// Pulling the challenged repo itself starts cold, proving the fallback
		// token was never seeded under it.
		const otherUrl = "https://mirror.example/v2/scope-fallback-other/blobs/sha256:aaa";
		const beforeOther = spy.mock.calls.length;
		expect((await app.request(otherUrl)).status).toBe(200);
		const otherCalls = seenRequests(spy).slice(beforeOther);
		expect(otherCalls[0]).toMatchObject({
			url: "/v2/scope-fallback-other/blobs/sha256:aaa",
			authorization: null,
		});
		expect(otherCalls.filter((call) => call.url.startsWith("/token"))).toHaveLength(1);
	});

	it("does not cache tokens with short, non-positive, or invalid lifetimes", async () => {
		for (const [repo, expiresIn] of [
			["short-expiry", 5],
			["zero-expiry", 0],
			["bad-expiry", "soon"],
		] as const) {
			const { spy } = stubTokenUpstream({
				tokenJsonForScope: (scope) => ({ token: `tok-for-${scope}`, expires_in: expiresIn }),
			});
			const url = `https://mirror.example/v2/${repo}/blobs/sha256:aaa`;
			for (let pull = 0; pull < 2; pull++) {
				const beforePull = spy.mock.calls.length;
				expect((await app.request(url)).status).toBe(200);
				expect(
					seenRequests(spy)
						.slice(beforePull)
						.filter((call) => call.url.startsWith("/token")),
				).toHaveLength(1);
			}
		}
	});

	it("does not cache tokens whose issue time already expired", async () => {
		const { spy } = stubTokenUpstream({
			tokenJsonForScope: (scope) => ({
				token: `tok-for-${scope}`,
				expires_in: 300,
				issued_at: new Date(Date.now() - 600_000).toISOString(),
			}),
		});
		const url = "https://mirror.example/v2/expired-issued/blobs/sha256:aaa";
		for (let pull = 0; pull < 2; pull++) {
			const beforePull = spy.mock.calls.length;
			expect((await app.request(url)).status).toBe(200);
			expect(
				seenRequests(spy)
					.slice(beforePull)
					.filter((call) => call.url.startsWith("/token")),
			).toHaveLength(1);
		}
	});

	it("does not cache tokens when the authenticated retry fails", async () => {
		const { spy } = stubTokenUpstream({ authenticatedStatus: 404 });
		const url = "https://mirror.example/v2/retry-fail/blobs/sha256:aaa";
		const path = "/v2/retry-fail/blobs/sha256:aaa";
		const bearer = "Bearer tok-for-repository:retry-fail:pull";
		for (let pull = 0; pull < 2; pull++) {
			const beforePull = spy.mock.calls.length;
			expect((await app.request(url)).status).toBe(404);
			const pullCalls = seenRequests(spy).slice(beforePull);
			expect(pullCalls.filter((call) => call.url.startsWith("/token"))).toHaveLength(1);
			expect(pullCalls).toContainEqual(
				expect.objectContaining({ url: path, authorization: bearer }),
			);
		}
	});
});

describe("pull token cache expiry", () => {
	it("bounds cached TTL by issue time without letting future timestamps extend it", async () => {
		const { spy } = stubTokenUpstream({
			tokenJsonForScope: (scope) => ({
				token: `tok-for-${scope}`,
				expires_in: 300,
				issued_at: new Date(
					Date.now() + (scope.includes("ttl-future") ? 3_600_000 : -20_000),
				).toISOString(),
			}),
		});
		const beforeAged = spy.mock.calls.length;
		expect(
			(await app.request("https://mirror.example/v2/ttl-inspect/blobs/sha256:aaa")).status,
		).toBe(200);
		// 300s validity aged 20s, minus the 10s margin: at most 270s cached.
		const agedMaxAge = await cachedTokenMaxAge(TEST_HOST, "ttl-inspect");
		expect(agedMaxAge).not.toBeNull();
		expect(agedMaxAge as number).toBeLessThanOrEqual(270);
		expect(agedMaxAge as number).toBeGreaterThanOrEqual(260);
		expect(
			seenRequests(spy)
				.slice(beforeAged)
				.filter((call) => call.url.startsWith("/token")),
		).toHaveLength(1);
		const beforeFuture = spy.mock.calls.length;
		expect(
			(await app.request("https://mirror.example/v2/ttl-future/blobs/sha256:aaa")).status,
		).toBe(200);
		// A future issue time is clamped to receipt: at most 300s minus margin.
		const futureMaxAge = await cachedTokenMaxAge(TEST_HOST, "ttl-future");
		expect(futureMaxAge).not.toBeNull();
		expect(futureMaxAge as number).toBeLessThanOrEqual(290);
		expect(futureMaxAge as number).toBeGreaterThanOrEqual(280);
		expect(
			seenRequests(spy)
				.slice(beforeFuture)
				.filter((call) => call.url.startsWith("/token")),
		).toHaveLength(1);
	});
});
