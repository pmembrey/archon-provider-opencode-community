# OpenCode workflow provider for Archon

Run Archon workflows with OpenCode V2 and the models configured in your OpenCode installation. The Archon provider ID is `opencode-community`. Use the same `backend/model` reference you use in OpenCode, including model IDs that contain additional slashes.

## Install from this checkout

Put OpenCode V2 on the Archon host's `PATH`. The plugin targets Archon 0.17.1, protocol 4, and uses the OpenCode 2.3.2 client.

Where it has been tested:

| Host | OpenCode CLIs | Model and route | Evidence |
| --- | --- | --- | --- |
| macOS arm64 | 2.3.2, 2.4.1 | mtplx/mtplx-bonsai-2-27b-optimized-speed (self-hosted inference box) | Provider-port development and workflow runs, 2026-11-29, including a structured turn that read a synthetic file and returned its exact UUID |
| Linux x86_64 | V2 (exact CLI version not recorded) | Kimi 3.1 Pro via an OpenCode Go subscription | Live workflow run and green lint/test on 2026-11-30, except tests that require an Archon checkout or the V1.19.6 binary |

From the plugin checkout, run the following with Bun. Supply a local Archon source checkout with its CLI dependencies installed.

```sh
bun install --frozen-lockfile
bun run install:local /path/to/Archon
```

The installer builds a binary for the current host and calls Archon's installer to verify its checksum and descriptor and write its receipt. It uses the active Archon home. Set `ARCHON_HOME` to try a separate installation. Running the command again updates that installation. Restart a running Archon server to load the receipt. A new CLI process picks it up immediately.

```sh
archon plugin list
archon plugin remove pmembrey/archon-provider-opencode-community
```

For a tagged distribution, `bun run build` produces the host's platform-named executable and `checksums.txt` in `dist/`. Archon 0.17.1 downloads GitHub release assets anonymously. The local installer works with a private checkout.

## Use in a workflow

```yaml
name: inspect-change
description: Summarize the working tree using a configured open model.
provider: opencode-community
model: mtplx/mtplx-bonsai-2-27b-optimized-speed
nodes:
  - id: summarize
    prompt: Read the current changes and summarize their effect.
```

For an existing workflow, change its provider selection from `opencode` to `opencode-community`. The plugin uses OpenCode's native authentication, project directory, guidance, permissions and session history. A single-agent turn can resume in another plugin process.

Named agents can select their own model, instructions, tools and skills. A multi-agent node runs its agents concurrently, reports their answers in declaration order, and returns structured answers under each agent's key. If an agent fails, the node cancels its siblings and reports the usage measured across the group. Tool calls keep any terminal status OpenCode reported. Calls still open at cancellation are marked cancelled.

Structured turns expose the requested schema on a final-result tool. The model can use ordinary tools first. The plugin requires tool selection on supported wire formats and validates the completed submission before returning it to Archon. Structured workflows require a backend that supports the corresponding tool-calling protocol. The integration suite exercises an OpenAI-compatible endpoint. Tests also cover request translation for Responses, Messages and Gemini. A live run on the local Bonsai model shown above read a synthetic file and submitted its exact UUID.

## Capability scoping

The plugin filters external plugins, skills and MCP servers per turn, verifies the effective inventory before sending the prompt, and leaves operator-authored files intact. An agent can request specific native skills. Top-level workflow fields for MCP, skills and plugins are unsupported. Archon reports top-level tool restrictions as unsupported. Per-agent tool settings preserve the underlying native permission decision, including an operator's denial. An unattended native permission prompt fails the turn and closes its pending tool call.

In `OPENCODE_CONFIG_CONTENT`, use literal policy selectors for workflow capabilities. The plugin rejects an inline rule if a native environment or file substitution could turn it into an undeclared grant. Native substitutions for provider credentials and model settings still work.

A higher-priority native policy can explicitly allow an ambient plugin despite the turn's deny rule. OpenCode can initialize that plugin before it exposes its inventory. The adapter then rejects the turn before model inference. Use a native policy that permits the workflow scope on hosts where plugin initialization itself must be prevented.

## Verify

```sh
bun run typecheck
bun run lint
bun run test
OPENCODE_V2_BIN=/path/to/v2/opencode bun run test:integration
```

The integration tests start a compiled plugin and real OpenCode processes against an isolated loopback model. To include the V1 differential and installed-workflow tests, supply the Archon 0.17.1 source checkout at commit `fdc50f6b22095cf4234b51474e55661910cfc1e4`, its installed CLI dependencies, and the V1.19.6 executable.

```sh
ARCHON_BASELINE_ROOT=/path/to/Archon \
OPENCODE_V1_BIN=/path/to/v1/opencode \
OPENCODE_V2_BIN=/path/to/v2/opencode \
bun run test:integration
```

The differential covers a tool turn, cross-process resume, structured submission, model selection, system instructions, usage and stop reason. It also checks two deliberate corrections. The bundled adapter echoes the user prompt as assistant text and omits the structured answer stored by V1. The plugin returns the assistant's own text and the validated structured answer. The approved scope is recorded in the [parity design](docs/superpowers/specs/2026-11-29-opencode-provider-design.md).

The vendored provider contract comes directly from the pinned Archon tree. Regenerate it with `scripts/vendor-contract.sh /path/to/Archon`. Its upstream MIT notice accompanies the archive in [vendor/ARCHON-LICENSE](vendor/ARCHON-LICENSE).
