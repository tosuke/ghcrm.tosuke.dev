import { defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "ghcrm-tosuke-dev",
		compatibilityDate: "2026-11-27",
		entrypoint,
		cache: { enabled: true },
		domains: ["ghcrm.tosuke.dev"],
		previewUrls: true,
	},
});
