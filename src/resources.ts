import type { Context } from "hono";
import { fetchUpstreamAnonymous } from "./upstream.ts";

function isConditionalRequest(c: Context): boolean {
	return (
		c.req.header("If-None-Match") !== undefined ||
		c.req.header("If-Modified-Since") !== undefined ||
		c.req.header("If-Match") !== undefined ||
		c.req.header("If-Unmodified-Since") !== undefined
	);
}

// ---- Blob: immutable content bytes. Long-lived, no content negotiation. ----

const BLOB_TTL = 31536000;

export async function serveBlob(c: Context, repo: string, digest: string): Promise<Response> {
	const cacheable = c.req.method === "GET" && !isConditionalRequest(c);
	const upstreamResponse = await fetchUpstreamAnonymous(c.req.raw, new URL(c.req.url), repo);
	const headers = new Headers(upstreamResponse.headers);
	if (
		upstreamResponse.status === 200 &&
		digest.startsWith("sha256:") &&
		headers.get("Docker-Content-Digest") === null
	)
		headers.set("Docker-Content-Digest", digest);
	// Set before constructing the response: new Response copies headers instead of referencing them.
	headers.set(
		"Cache-Control",
		cacheable && upstreamResponse.status === 200 ? `public, max-age=${BLOB_TTL}` : "no-store",
	);
	// new Response, not c.body: upstream statuses are dynamic numbers, but c.body only accepts literal status types.
	return new Response(upstreamResponse.body, {
		status: upstreamResponse.status,
		headers,
	});
}

// ---- Manifest: JSON descriptors. Digest references are immutable, tags expire fast.
// Manifests vary by Accept (OCI vs Docker media types), so the edge needs Vary. ----

const MANIFEST_TAG_TTL = 300;
const MANIFEST_DIGEST_TTL = 31536000;

export async function serveManifest(
	c: Context,
	repo: string,
	reference: string,
): Promise<Response> {
	const cacheable = c.req.method === "GET" && !isConditionalRequest(c);
	const byDigest = reference.includes(":");
	const upstreamResponse = await fetchUpstreamAnonymous(c.req.raw, new URL(c.req.url), repo);
	const headers = new Headers(upstreamResponse.headers);
	const vary = headers.get("Vary");
	if (vary === null) headers.set("Vary", "Accept");
	else if (vary.trim() !== "*") {
		const parts = vary.split(",").map((part) => part.trim());
		if (!parts.some((part) => part.toLowerCase() === "accept")) parts.push("Accept");
		headers.set("Vary", parts.join(", "));
	}
	const ttl = byDigest ? MANIFEST_DIGEST_TTL : MANIFEST_TAG_TTL;
	headers.set(
		"Cache-Control",
		cacheable && upstreamResponse.status === 200 ? `public, max-age=${ttl}` : "no-store",
	);
	return new Response(upstreamResponse.body, {
		status: upstreamResponse.status,
		headers,
	});
}

// ---- Tags: mutable paginated listing. Short TTL, host-relative pagination links. ----

const TAGS_TTL = 60;

export async function serveTags(c: Context, repo: string): Promise<Response> {
	const cacheable = c.req.method === "GET" && !isConditionalRequest(c);
	const upstreamResponse = await fetchUpstreamAnonymous(c.req.raw, new URL(c.req.url), repo);
	const headers = new Headers(upstreamResponse.headers);
	const link = headers.get("Link");
	// Absolute upstream links would leak across hostnames: the edge cache key omits the host.
	if (link !== null && link.includes("https://ghcr.io"))
		headers.set("Link", link.split("https://ghcr.io").join(""));
	headers.set(
		"Cache-Control",
		cacheable && upstreamResponse.status === 200 ? `public, max-age=${TAGS_TTL}` : "no-store",
	);
	return new Response(upstreamResponse.body, {
		status: upstreamResponse.status,
		headers,
	});
}

export function serveUnknown(): Response {
	return Response.json(
		{ errors: [{ code: "NAME_UNKNOWN", message: "unknown repository" }] },
		{ status: 404, headers: { "Cache-Control": "no-store" } },
	);
}
