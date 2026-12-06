import { Hono, type Context } from "hono";
import { REGISTRY_PATHS, rejectClientCredentials } from "./guards.ts";
import { serveBlob, serveManifest, serveTags, serveUnknown } from "./resources.ts";

const app = new Hono();

function isReadOnly(c: Context): boolean {
	return c.req.method === "GET" || c.req.method === "HEAD";
}

const repository = new Hono();
repository.on(["GET", "HEAD"], "/:repo{.+}/blobs/:digest", rejectClientCredentials, (c) =>
	serveBlob(c, c.req.param("repo"), c.req.param("digest")),
);
repository.on(["GET", "HEAD"], "/:repo{.+}/manifests/:reference", rejectClientCredentials, (c) =>
	serveManifest(c, c.req.param("repo"), c.req.param("reference")),
);
repository.on(["GET", "HEAD"], "/:repo{.+}/tags/list", rejectClientCredentials, (c) =>
	serveTags(c, c.req.param("repo")),
);

app
	.route("/v2", repository)
	.get("/", (c) => {
		return c.text(
			"ghcrm.tosuke.dev is an OCI registry mirror for public ghcr.io repositories.\n",
			200,
			{
				"Cache-Control": "no-store",
			},
		);
	})
	.on("GET", ["/v2", "/v2/"], rejectClientCredentials, (c) => {
		return c.body(null, 200, {
			"Docker-Distribution-Api-Version": "registry/2.0",
			"Cache-Control": "no-store",
		});
	});

// Registered after the resource routes: non-GET/HEAD under /v2/* is denied,
// while unmatched GET/HEAD shapes stay a registry 404.
for (const path of REGISTRY_PATHS) {
	app.all(path, (c) => {
		if (!isReadOnly(c)) {
			return c.json({ errors: [{ code: "DENIED", message: "public pull mirror only" }] }, 403, {
				"Cache-Control": "no-store",
			});
		}
		return serveUnknown();
	});
}

app.notFound((c) => {
	return c.json({ errors: [{ code: "NAME_UNKNOWN", message: "unknown repository" }] }, 404, {
		"Cache-Control": "no-store",
	});
});

app.onError((err, c) => {
	console.error(err);
	return c.json({ errors: [{ code: "UNAVAILABLE", message: "upstream unavailable" }] }, 502, {
		"Cache-Control": "no-store",
	});
});

export default app;
