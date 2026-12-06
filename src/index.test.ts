import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import app from "./index.ts";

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

it("never forwards client Bearer tokens", async () => {
	const response = await exports.default.fetch("https://example.com/v2/foo/bar/manifests/latest", {
		headers: { Authorization: "Bearer client-supplied" },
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

async function withFakeUpstream(
	repo: string,
	routes: Record<string, { status?: number; headers?: Record<string, string>; body?: string }>,
	run: (seen: SeenRequest[]) => Promise<void>,
): Promise<void> {
	const seen: SeenRequest[] = [];
	const realFetch = globalThis.fetch;
	const challenge = `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:${repo}:pull"`;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
		);
		const headers = new Headers(init?.headers);
		seen.push({
			url: url.pathname + url.search,
			authorization: headers.get("Authorization"),
			range: headers.get("Range"),
		});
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
	}) as typeof fetch;
	try {
		await run(seen);
	} finally {
		globalThis.fetch = realFetch;
	}
}

it("pulls a blob through the anonymous token exchange", async () => {
	await withFakeUpstream(
		"a/b",
		{ "/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" }, body: "BLOB" } },
		async (seen) => {
			const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc");
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("BLOB");
			expect(response.headers.get("Docker-Content-Digest")).toBe("sha256:abc");
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000");
			expect(response.headers.get("Vary")).toBe(null);
			// Anonymous first hit, token fetched without credentials, retry with Bearer.
			expect(seen.map((call) => call.authorization)).toEqual([null, null, "Bearer tok"]);
		},
	);
});

it("caches tag manifests briefly and digests for a year", async () => {
	await withFakeUpstream(
		"a/b",
		{
			"/v2/a/b/manifests/latest": { headers: { "Content-Type": "application/json" }, body: "{}" },
			"/v2/a/b/manifests/sha256:abc": {
				headers: { "Content-Type": "application/json" },
				body: "{}",
			},
		},
		async () => {
			const tag = await app.request("https://mirror.example/v2/a/b/manifests/latest", {
				headers: { Accept: "application/vnd.oci.image.index.v1+json" },
			});
			expect(tag.headers.get("Cache-Control")).toBe("public, max-age=300");
			expect(tag.headers.get("Vary")).toBe("Accept");
			const digest = await app.request("https://mirror.example/v2/a/b/manifests/sha256:abc", {
				headers: { Accept: "application/vnd.oci.image.index.v1+json" },
			});
			expect(digest.headers.get("Cache-Control")).toBe("public, max-age=31536000");
		},
	);
});

it("merges Accept into an upstream Vary instead of replacing it", async () => {
	await withFakeUpstream(
		"a/b",
		{
			"/v2/a/b/manifests/latest": {
				headers: { Vary: "Accept-Encoding" },
				body: "{}",
			},
		},
		async () => {
			const response = await app.request("https://mirror.example/v2/a/b/manifests/latest");
			expect(response.headers.get("Vary")).toBe("Accept-Encoding, Accept");
		},
	);
});

it("relativizes paginated tag links and caches tags briefly", async () => {
	await withFakeUpstream(
		"a/b",
		{
			"/v2/a/b/tags/list": {
				headers: { Link: '</v2/a/tags/list?n=1>; rel="next"' },
				body: "{}",
			},
		},
		async () => {
			const response = await app.request("https://mirror.example/v2/a/b/tags/list?n=2");
			expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
		},
	);
	await withFakeUpstream(
		"a",
		{
			"/v2/a/tags/list": {
				headers: { Link: '<https://ghcr.io/v2/a/tags/list?n=1>; rel="next"' },
				body: "{}",
			},
		},
		async () => {
			const response = await app.request("https://mirror.example/v2/a/tags/list");
			expect(response.headers.get("Link")).toBe('</v2/a/tags/list?n=1>; rel="next"');
		},
	);
});

it("marks proxied upstream errors no-store", async () => {
	await withFakeUpstream(
		"a/b",
		{ "/v2/a/b/manifests/latest": { status: 404, headers: { "Cache-Control": "public" } } },
		async () => {
			const response = await app.request("https://mirror.example/v2/a/b/manifests/latest");
			expect(response.status).toBe(404);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		},
	);
});

it("passes conditional requests through without caching", async () => {
	await withFakeUpstream(
		"a/b",
		{ "/v2/a/b/blobs/sha256:abc": { status: 304, headers: {} } },
		async () => {
			const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
				headers: { "If-None-Match": '"sha256:abc"' },
			});
			expect(response.status).toBe(304);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
		},
	);
});

it("fetches full bodies for Range requests and ignores the range upstream", async () => {
	await withFakeUpstream(
		"a/b",
		{ "/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" }, body: "BLOB" } },
		async (seen) => {
			const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
				headers: { Range: "bytes=0-1" },
			});
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("BLOB");
			for (const call of seen) expect(call.range).toBe(null);
		},
	);
});

it("answers blob HEAD without a body", async () => {
	await withFakeUpstream(
		"a/b",
		{ "/v2/a/b/blobs/sha256:abc": { headers: { "Content-Length": "4" } } },
		async () => {
			const response = await app.request("https://mirror.example/v2/a/b/blobs/sha256:abc", {
				method: "HEAD",
			});
			expect(response.status).toBe(200);
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(await response.text()).toBe("");
		},
	);
});

it("rejects client Bearer tokens before touching the upstream", async () => {
	await withFakeUpstream("a/b", {}, async (seen) => {
		const response = await app.request("https://mirror.example/v2/a/b/manifests/latest", {
			headers: { Authorization: "Bearer client-supplied" },
		});
		expect(response.status).toBe(403);
		expect(seen).toEqual([]);
	});
});
