# Repository Guidelines

When updating this guide, edit the relevant existing section in place. Consolidate overlapping guidance and add a section only if the topic has no suitable home.

## Architecture

This repository implements `ghcrm.tosuke.dev`, a read-only OCI registry mirror for public `ghcr.io` repositories on Cloudflare Workers using Hono, `cf` CLI, and Vite+ (`vp`).

- `cloudflare.config.ts` - Worker configuration (entrypoint, edge cache, custom domain)
- `src/index.ts` - Hono routes and error handlers
- `src/guards.ts` - Client credential rejection middleware
- `src/resources.ts` - Blob, manifest, and tag handlers with edge cache headers
- `src/upstream.ts` - Anonymous `ghcr.io` fetch and token exchange

## Coding Style

Show how the implementation works (How) through names and control flow. Keep logic inline by default. Extract existing duplicate code only when it is expected to serve the same purpose over time. Use comments to explain why an obvious alternative was ruled out (Why not).

Use ASCII parentheses `(` and `)` in comments and documentation, including Japanese text.

## Verification

Run `pnpm check` (Worker types, lint, format, typecheck) and `pnpm test` (Vitest on Workers runtime) before committing. Use `pnpm format` to auto-format.

Use test names and assertions to describe expected behavior (What). Keep secrets and local credentials out of commits and logs.

## Commits and Pull Requests

Follow Conventional Commits with an optional scope, as in `docs: update contributor guidelines` or `fix(search): preserve result ordering`. Explain the motivation (Why) in the commit body when it is unclear from the subject. In pull requests, summarize the change, record verification steps, and link related issues.
