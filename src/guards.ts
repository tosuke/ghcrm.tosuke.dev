import { createMiddleware } from "hono/factory";

export const REGISTRY_PATHS = ["/v2", "/v2/", "/v2/*"] as const;

function isClientCredential(value: string): boolean {
	const scheme = value.toLowerCase();
	return scheme.startsWith("basic ") || scheme.startsWith("bearer ");
}

// Guards as middleware, not a trailing deny-all route: a deny route registered after handlers could shadow them.
export const rejectClientCredentials = createMiddleware(async (c, next) => {
	if (isClientCredential(c.req.header("Authorization") ?? "")) {
		return c.json({ errors: [{ code: "DENIED", message: "public repositories only" }] }, 403, {
			"Cache-Control": "no-store",
		});
	}
	await next();
});
