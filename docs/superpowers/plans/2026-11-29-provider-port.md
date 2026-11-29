# OpenCode V2 provider implementation plan

Implement the [approved design](../specs/2026-11-29-opencode-provider-design.md) on a feature branch. Target OpenCode 2.3.2 and Archon 0.17.1 protocol 4. Use one provider ID, `opencode-community`, for all configured backends.

- [x] Package the exact Archon contract, pin the V2 client, and connect the provider executable to `serveProvider`. Verify the release binary through `connectProvider` and the upstream conformance harness.
- [x] Translate V2 session events into contract events in `src/events.ts`. Test replay, unrelated turns, completed and interrupted tools, usage, structured answers and terminal errors.
- [x] Prepare each workflow's config and native plugin under `src/config.ts`. Test native guidance and settings, ambient capability suppression, per-agent instructions and restrictions, and a schema-bearing final tool.
- [x] Own native service, inbox, cancellation, permission decisions, and fresh/resumed sessions in `src/runtime.ts`. Verify clean shutdown and independent work across sessions and plugin processes.
- [x] Aggregate multiple named agents in `src/provider.ts`. Test deterministic result ordering, namespaced tools, usage and failure handling.
- [x] Run a loopback model through the executable and compare observable behavior with the bundled adapter. Document installation, model selection, exact tested versions, and any remaining parity gaps.
