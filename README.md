# ghcrm.tosuke.dev

Read-only OCI registry pull mirror for public `ghcr.io` repositories, running on Cloudflare Workers.

## Usage

Replace `ghcr.io` with `ghcrm.tosuke.dev` when pulling public images:

```sh
docker pull ghcrm.tosuke.dev/<owner>/<image>:<tag>
```

Only anonymous `GET` and `HEAD` requests to public repositories are allowed. Requests with client credentials (`Authorization: Basic` / `Bearer`) and non-read-only methods are rejected with `403`.

## Development

```sh
pnpm install
pnpm dev
```

Common commands:

- `pnpm test` - Run Vitest suite on Workers runtime
- `pnpm check` - Generate Worker types and run lint, format, and type checks
- `pnpm format` - Format files with Vite+
- `pnpm build` - Build the Worker bundle
- `pnpm deploy` - Deploy to Cloudflare Workers

## License

MIT
