# OpenCode workflow provider for Archon

Run Archon workflows with OpenCode V2 and the models configured in your OpenCode installation. The Archon provider ID is `opencode-community`. Use the same `backend/model` reference you use in OpenCode, including model IDs that contain additional slashes.

## Requirements

- Archon 0.19.x (provider protocol 6). The last provider release for protocol 4 is [v0.2.2](https://github.com/pmembrey/archon-provider-opencode-community/releases/tag/v0.2.2).
- Bun (developed and verified with 1.3.14; `install:local` compiles the provider binary for your host and Archon's installer verifies its checksum and descriptor before writing the install receipt).
- An OpenCode V2 executable on the Archon host's `PATH`. The plugin is built against the `@opencode/client` 2.3.2 package and supports OpenCode 2.4.3 or newer within the 2.x series. No model API keys are configured here; credentials and provider settings come from your OpenCode installation.
- The installed-workflow test uses an Archon v0.19.0 checkout with its CLI dependencies installed. The V1/V2 parity test uses a separate checkout of the historical bundled adapter and an OpenCode 1.19.6 executable.

The integration suite exercises OpenCode **2.4.3** and **2.5.1** on **macOS arm64** and **Linux x86_64** against a local OpenAI-compatible endpoint.

Earlier tests also exercised two live model routes.

| Host | OpenCode CLIs | Model and route |
| --- | --- | --- |
| macOS arm64 | 2.3.2, 2.4.1 | Bonsai 2 27b (self-hosted inference box) |
| Linux x86_64 | 2.3.2, 2.4.3 | Kimi 3.1 Pro via an OpenCode Go subscription |

## Install from this checkout

```sh
bun install --frozen-lockfile
bun run install:local /path/to/Archon
```

`install:local` builds a binary for the current host and installs it into the active Archon home through Archon's own installer. Set `ARCHON_HOME` to install into a separate Archon home. Running the command again updates that installation. A new CLI process picks up the change immediately; a running Archon server must be restarted to load it.

Check and remove:

```sh
archon plugin list
archon plugin remove pmembrey/archon-provider-opencode-community
```

For a tagged distribution, `bun run build` produces the host's platform-named executable and `checksums.txt` in `dist/`. The [`release` workflow](.github/workflows/release.yml) builds the tested platforms (macOS arm64 and Linux x86_64), runs the checks on each, and publishes the binaries with one combined `checksums.txt` when a `v*` tag is pushed. Archon downloads GitHub release assets anonymously, so no download token is needed; the local installer works with a private checkout that was never published.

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

The `model` line above is one author's local inference box. Replace `backend/model` with a reference your own OpenCode resolves.

Archon v0.19 removed its bundled OpenCode adapter. To migrate a workflow that used it, change `provider: opencode` to `provider: opencode-community`. Workflows already using `opencode-community` keep that ID. The plugin uses OpenCode's native authentication, project directory, guidance, permissions and session history. A single-agent turn can resume in another plugin process.

Set `effort: high` on a workflow or an individual node to control reasoning. For an installation-wide default, set `assistants.opencode-community.modelReasoningEffort` in Archon's config. A node setting overrides the workflow setting, and both override the installation default.

The provider looks up the selected model's variants in the project's OpenCode catalog for each turn, including named agents with model overrides. It uses the exact Archon level when available, otherwise the nearest lower level, or the lowest available level if all are higher. For example, a model offering only `low` and `high` uses `low` for `medium`. A model offering only a thinking toggle uses `thinking` for any explicit level. If the model offers no matching levels or thinking toggle, the turn fails before inference. When Archon supplies no effort, the turn uses the OpenCode model default, including when resuming after an explicit level. [OpenCode model variants](https://opencode.ai/docs/models/#variants)

Named agents can select their own model, instructions, tools and skills. A multi-agent node runs its agents concurrently, reports their answers in declaration order, and returns structured answers under each agent's key. If an agent fails, the node cancels its siblings and reports the usage measured across the group. Tool calls keep any terminal status OpenCode reported; calls still open at cancellation are marked cancelled.

Structured turns expose the requested schema on a final-result tool, and the model can use ordinary tools first. The plugin requires tool selection on supported wire formats and validates the completed submission before returning it to Archon, including JSON Schema `format` keywords; a schema naming a format this build cannot enforce is refused rather than accepted unchecked, and the optional bound keywords (`formatMinimum`, `formatMaximum` and the exclusive forms) are unsupported, so a schema that asks for one fails before inference. A structured workflow needs a backend that supports tool calling. The integration suite runs the OpenAI-compatible and Gemini Interactions drivers against local endpoints. Unit tests also cover Responses, Messages and Gemini GenerateContent.

## Capability scoping

Per turn, the plugin filters external plugins, skills and MCP servers, verifies the effective inventory before sending the prompt, and leaves operator-authored files intact. An agent can request specific native skills.

Top-level workflow fields for MCP, skills and plugins are unsupported, and Archon reports top-level tool restrictions as unsupported — put those settings on each named agent instead. Per-agent tool settings preserve the underlying native permission decision, including an operator's denial. An unattended native permission prompt fails the turn and closes its pending tool call.

In `OPENCODE_CONFIG_CONTENT`, use literal policy selectors for workflow capabilities: the plugin rejects an inline rule if a native environment or file substitution could turn it into an undeclared grant. Native substitutions for provider credentials and model settings still work.

A higher-priority native policy can explicitly allow an ambient plugin despite the turn's deny rule, and OpenCode may initialize that plugin before exposing its inventory; the adapter then rejects the turn before model inference. On hosts where plugin initialization itself must be prevented, use a native policy that permits only the workflow scope.

## Troubleshooting

- A turn fails immediately with no model output: check that OpenCode V2 is on the host's `PATH` and that the workflow's `model` names a `backend/model` reference exactly as your OpenCode configuration spells it, including slashes.
- A turn fails on a tool call that was waiting for a permission decision: unattended native permission prompts fail the turn by design; grant the tool in the agent's or OpenCode's permission configuration beforehand.
- Archon reports a workflow field as `unsupported`: top-level MCP, skills, plugin and tool-restriction settings have no provider-level equivalent — declare the capability per named agent instead.

## Verify

```sh
bun run typecheck
bun run lint
bun run test
bun run secret-scan
OPENCODE_V2_BIN=/path/to/v2/opencode bun run test:integration
```

The integration tests start a compiled plugin and real OpenCode processes against an isolated loopback model, not a live provider endpoint. `bun run test:integration:ci` discovers every test in `integration/` so a new test file is picked up without editing a script; the install, release-compatibility and V1/V2 parity cases skip unless their prerequisites are set.

`secret-scan` suppresses trufflehog's raw report by default because verified findings can contain live credentials; set `SECRET_SCAN_VERBOSE=1` when you need the full local output.

For the full suite, check out [Archon v0.19.0](https://github.com/coleam00/Archon/tree/f94d0e8e400abdd44dd9cbfdc1fe65e7faf582fc) as the host and `fdc50f6b22095cf4234b51474e55661910cfc1e4` in a second directory for parity. Use the OpenCode 1.19.6 binary for the bundled adapter and select either 2.4.3 or 2.5.1 for the plugin. [Archon baseline](https://github.com/coleam00/Archon/tree/fdc50f6b22095cf4234b51474e55661910cfc1e4) · [OpenCode releases](https://github.com/anomalyco/opencode/releases)

```sh
bun install --cwd /path/to/Archon-0.19.0 --frozen-lockfile --filter @archon/cli --ignore-scripts
bun install --cwd /path/to/Archon-parity-baseline --frozen-lockfile --filter @archon/cli --ignore-scripts
ARCHON_HOST_ROOT=/path/to/Archon-0.19.0 \
ARCHON_BASELINE_ROOT=/path/to/Archon-parity-baseline \
OPENCODE_V1_BIN=/path/to/1.19.6/opencode \
OPENCODE_V2_BIN=/path/to/2.5.1/opencode \
bun run test:integration
```

On macOS and Linux the V1 fixture uses an isolated `PATH`. Its SDK stops the server it started. The isolation prevents Archon 0.17.1's optional port lookup from killing a client connected to that server during teardown.

The differential compares against Archon's bundled V1 adapter across a tool turn, cross-process resume, structured submission, model selection, system instructions, usage and stop reason. It also checks two deliberate corrections: the bundled adapter can echo the user prompt as assistant text and omits the structured answer stored by V1, while this plugin returns the assistant's own text and the validated structured answer. The approved parity scope is recorded in the [parity design](docs/superpowers/specs/2026-11-29-opencode-provider-design.md).

On pushes to `main` and pull requests, CI runs the full integration suite with OpenCode 2.4.3 and 2.5.1 on both macOS arm64 and Linux x86_64. Each job verifies the release archive checksums and CLI versions, installs the compiled provider through Archon, and compares it with the bundled V1 adapter. CI also runs typecheck, lint and unit tests on Bun 1.3.14, and scans the full git history with checksum-pinned gitleaks and trufflehog (verified findings). [CI workflow](.github/workflows/ci.yml)

The vendored provider contract comes directly from the pinned Archon v0.19.0 host tree; regenerate it with `scripts/vendor-contract.sh /path/to/Archon`. Its upstream MIT notice accompanies the archive in [vendor/ARCHON-LICENSE](vendor/ARCHON-LICENSE).

## License

MIT — see [LICENSE](LICENSE). The vendored Archon provider contract is also MIT licensed ([vendor/ARCHON-LICENSE](vendor/ARCHON-LICENSE)).
