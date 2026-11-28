# OpenCode V2 workflow provider for Archon

## First release

Run existing OpenCode-backed workflow behavior through Archon's external provider interface and OpenCode V2. The operator can change the provider ID in workflow and assistant settings. Use `opencode-community` for the descriptor ID and `archon-provider-opencode-community` for the executable. The published pilot already uses `opencode-v2`. The model reference stays in OpenCode's native `backend/model` format, including model IDs containing additional slashes. One plugin serves the operator's configured backends.

The comparison baseline is Archon 0.17.1, checkout `fdc50f6b22095cf4234b51474e55661910cfc1e4`, with plugin protocol 4. The first V2 compatibility target is the operator's installed OpenCode 2.3.2. Record the CLI and matching client versions used in each release test. A future handoff of the bundled `opencode` ID requires agreement with Archon's maintainers. Runtime parity is independently testable with the working ID.

## Execution

Ship a contributor-owned executable with a provider manifest. Use Archon's version-matched provider contract and its stdio server, and route diagnostics through the provider log sink. Let OpenCode resolve its native authentication, model configuration, project guidance and permission policy in the requested checkout. Use the plugin contract's native-auth convention and a cheap CLI/runtime diagnostic. Explicit model selection must work for an operator-defined endpoint as well as a stock backend. Verify workflow capability scoping alongside preservation of native settings.

Translate each Archon turn into V2 session and prompt operations. Correlate events to the requested session and the submitted V2 inbox item so prior turns or concurrent agents do not contribute results or usage. Stream completed text and reasoning blocks, map tool starts and terminal outcomes, and report the model and stop reason when the runtime supplies them. Own cancellation and cleanup of the turn and any process the plugin starts. Preserve native session history so a later plugin process can resume a completed single-agent turn.

## Acceptance

| Workflow behavior | Evidence required through the plugin executable |
| --- | --- |
| Models and prompts | Run against a configured custom endpoint. Confirm the selected model and system instructions reach it. Exercise a model ID containing a slash and an agent-level override. |
| Sessions and tools | Resume a single-agent conversation in a second plugin process. A missing prior session takes the bundled adapter's observable fresh-session path. Exercise a successful, failed and interrupted tool call, each with its correct terminal event. |
| Named agents | Exercise one named agent and a node with two differently configured agents. Preserve per-agent instructions, model and tool settings, result order, scoped tool IDs and structured results keyed by agent. A multi-agent turn has no canonical resumable session ID. |
| Usage and failure | Compare cost, token counts and partial usage across tool steps and agents. Account for each assistant contribution once. Exercise an authentication failure, rate limit, unexpected stream closure, cancellation and an unanswered native permission prompt. |
| Structured output | Send the requested schema through a mechanism that enforces it during generation. Verify what reaches the backend, accept a conforming result, and fail a missing or malformed result. Include a turn that uses an ordinary tool before returning its structured result. |
| Isolation and lifecycle | Run two turns concurrently, cancel one, and prove the other finishes. Verify cleanup on cancellation and normal exit. Preserve the operator's authored files and prevent undeclared capabilities from becoming available to the model. |

Use Archon's conformance harness against the executable. Run equivalent workflow fixtures through the bundled adapter and through the installed plugin, using the CLI/runtime version each adapter supports. Compare observable results and typed events. A controlled model endpoint can deterministically exercise request shape and failure cases. Confirm at least one operator-selected open model through a real V2 turn before claiming release parity.

## First technical proof

Start with structured output. The bundled adapter passes `format: { type: 'json_schema', schema }` to V1. OpenCode V1 registers a schema-bearing result tool and requires a tool call. V2.3.2 exposes tool registration and session hooks, but its public session prompt has no corresponding format field. Prove a V2 mechanism all the way to the backend, including ordinary tool use before the final result. Report an unproven guarantee as a parity gap. A schema check after free-text generation establishes only the `best-effort` tier.

Take capability claims from verified behavior. In particular, the bundled adapter applies per-agent tool settings. Archon tracks its inaccurate declaration about top-level tool restrictions in issue 5560. Keep that distinction visible in the descriptor and tests.

## Source references

- [Bundled OpenCode execution and tests](https://github.com/coleam00/Archon/tree/fdc50f6b22095cf4234b51474e55661910cfc1e4/packages/providers/src/community/opencode)
- [Archon plugin wire contract](https://github.com/coleam00/Archon/blob/fdc50f6b22095cf4234b51474e55661910cfc1e4/packages/provider-contract/src/plugin/wire.ts) and [provider capability definitions](https://github.com/coleam00/Archon/blob/fdc50f6b22095cf4234b51474e55661910cfc1e4/packages/provider-contract/src/capabilities.ts)
- [V1 structured-output implementation](https://github.com/anomalyco/opencode/blob/v1.19.6/packages/opencode/src/session/prompt.ts#L1243) and [V2.3.2 session prompt](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/client/src/promise/generated/types.ts#L3493)
- [V2 tool registration](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/plugin/src/promise/tool.ts) and [session request construction](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/session/model-request.ts)
- [Archon's tool restriction issue](https://github.com/coleam00/Archon/issues/5560) and [the public OpenCode V2 pilot](https://github.com/dadu523/archon-provider-opencode-v2)
