# OpenCode workflow provider for Archon

Run Archon workflows with OpenCode V2 and the models configured in your OpenCode installation. The Archon provider ID is `opencode-community`. Use the same `backend/model` reference you use in OpenCode, including model IDs that contain additional slashes.

## Requirements

- Archon 0.20.x (provider protocol 8). For Archon 0.19.x, stay on [v0.5.2](https://github.com/pmembrey/archon-provider-opencode-community/releases/tag/v0.5.2) (protocol 6). The last provider release for protocol 4 is [v0.2.2](https://github.com/pmembrey/archon-provider-opencode-community/releases/tag/v0.2.2).
- Bun (developed and verified with 1.3.14; `install:local` compiles the provider binary for your host and Archon's installer verifies its checksum and descriptor before writing the install receipt).
- An OpenCode V2 executable on the Archon host's `PATH`. The plugin is built against the `@opencode/client` 2.3.2 package and supports OpenCode 2.4.3 or newer within the 2.x series. The provider checks the running service version on each turn and on model discovery. Credentials and provider settings come from your OpenCode installation.
- The installed-workflow test uses an Archon v0.20.2 checkout with its CLI dependencies installed. The V1/V2 parity test uses a separate checkout of the historical bundled adapter and an OpenCode 1.19.6 executable.

The release tests and publication script use `jq`. Publication also uses an authenticated GitHub CLI with `gh api --paginate --slurp` support. The script checks all matching public assets against the local build before uploading any missing file.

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

### Upgrading from Archon 0.19

Keep the running 0.19 installation paired with provider v0.5.2. To test the new pair before switching, use a separate home and an Archon 0.20 checkout with its CLI dependencies installed.

```sh
(
  ARCHON_HOME="$(mktemp -d)" || exit 1
  export ARCHON_HOME
  bun run install:local /path/to/Archon-0.20.2 &&
    bun /path/to/Archon-0.20.2/packages/cli/src/cli.ts plugin list
)
```

For an in-place upgrade, stop the old server first. Run `install:local` against the 0.20 checkout with `ARCHON_HOME` set to the intended installation. The local installer can upgrade a protocol 6 receipt for this plugin if no other receipts need repair. It checks the old executable against its recorded checksum unless you have moved it aside. Run `archon plugin list` to diagnose a refused update. Start the 0.20 server after installing the matching plugin. Keep the provider ID and model references in existing workflows.

For a GitHub installation, once the matching release is published, use `archon plugin update pmembrey/archon-provider-opencode-community@v0.6.0` with Archon 0.20.

Archon 0.20 also changes the [workflow CLI](https://github.com/coleam00/Archon/blob/ab9e3062a45bc5dc77533fbad55538b1cc0ed251/packages/docs-web/src/content/docs/reference/cli.md). Register the project once with `archon project add --path . --name my-project`. Run a committed workflow with `archon workflow run --workflow inspect-change --project my-project`.

### Check or remove the installation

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

Archon v0.19 removed its bundled OpenCode adapter. To migrate a workflow that used it, change `provider: opencode` to `provider: opencode-community`. Workflows already using `opencode-community` keep that ID. The plugin uses OpenCode's native authentication, project directory, guidance, permissions and session history. Single-agent and named group turns can resume in another provider process.

Set `effort: high` on a workflow or an individual node to control reasoning. For an installation-wide default, set `assistants.opencode-community.modelReasoningEffort` in Archon's config. A node setting overrides the workflow setting, and both override the installation default.

The provider looks up the selected model's variants in the project's OpenCode catalog for each turn, including named agents with model overrides. It uses the exact Archon level when available, otherwise the nearest lower level, or the lowest available level if all are higher. For example, a model offering only `low` and `high` uses `low` for `medium`. A model offering only a thinking toggle uses `thinking` for any explicit level. If the model offers no matching levels or thinking toggle, the turn fails before inference. When Archon supplies no effort, the turn uses the OpenCode model default, including when resuming after an explicit level. [OpenCode model variants](https://opencode.ai/docs/models/#variants)

## Sessions and named agents

Archon can fork a completed session without changing the original. The source must belong to the same checkout and be idle. A fork or an explicit in-place continuation requires an empty inbox. Ordinary single-session resume can join the existing queue.

If the source is missing or belongs to a different or deleted worktree, the provider leaves the old session untouched.

- Ordinary single-session resume warns “Starting fresh conversation”, creates a session in the requested checkout and reports `resumed: false`.
- Explicit forks, in-place continuations and group resumes report `sessionNotFound` before any model work so Archon can decide whether to start over. Named resumes require the original history.

A node with multiple agents starts them concurrently. Each agent gets its own history, model, instructions, tools and skills. The provider checks all agents before sending any prompt. If an agent fails, the provider cancels its siblings and includes their measured usage. Answers appear in declaration order. Reasoning stays in thought events. Open tool calls retain observed outcomes or receive a cancellation.

The group session ID encodes the mapping from agent names to native session IDs. Treat it as opaque. A group can fork one predecessor into separate histories or fork and resume another group with the same names. Use `context: fresh` on a following node that changes the group or returns to a single agent. OpenCode cannot merge multiple independent histories into one session.

Engine messages reach each active member in order at the next model step. They cannot interrupt a blocked tool. A refused or undelivered message produces a warning. `systemPrompt` replaces native system instructions, including project guidance. `appendSystemPrompt` preserves those instructions. Replacement takes precedence when both are set. The explicit agent prompt and required result instructions still apply.

## Structured results

Use a tool-capable backend. The provider requests a schema-bearing `archon_submit_result` call and validates the submitted arguments. OpenAI-compatible transports receive a strict function definition. Gemini uses required tool selection. Actual decoding guarantees depend on the backend. Integration tests exercise OpenAI-compatible and Gemini Interactions requests against local endpoints. Unit tests also cover Responses, Messages and Gemini GenerateContent.

When OpenCode moves a foreground `shell` command to the background after a timeout, the model may end its response with a status update. If the structured turn still needs an answer, the plugin waits for that command's completion notice and lets OpenCode resume the same turn. It does not poll or rerun the command. Explicit `background: true` jobs and Code Mode scripts do not trigger this wait. Archon's cancellation and idle timeout still apply.

A turn that ends at the output-token limit fails structured validation, even if the model submitted a result earlier. On a completed turn, a successful result tool call takes precedence. If OpenCode finishes successfully without one, even after a failed call, the provider checks the final assistant step for a complete JSON object. The answer can be plain JSON or a single Markdown code block with a `json` label or no label. A plain introductory sentence may precede the object or fence. Earlier JSON examples, broken wrappers, trailing prose and incomplete output are rejected. The same schema validator runs locally without another model request. Earlier steps, failed tool arguments and reasoning cannot supply an answer.

Use an object at the root and list every property in `required`, including nested fields. Strict preparation closes objects. Use nullable fields for optional values. Unknown formats, unsupported schema conversions and the optional format bounds such as `formatMinimum` fail before inference.

For a group, declare one object property per agent. Each agent sees only its portion of the node schema. The provider checks the combined result against the whole schema before returning it to Archon.

```yaml
  - id: compare
    prompt: Review the change and return one finding.
    agents:
      first: { description: First reviewer, prompt: Check correctness }
      second: { description: Second reviewer, prompt: Check performance }
    output_format:
      type: object
      properties:
        first: { type: object, properties: { answer: { type: string } }, required: [answer], additionalProperties: false }
        second: { type: object, properties: { answer: { type: string } }, required: [answer], additionalProperties: false }
      required: [first, second]
      additionalProperties: false
```

For a workflow node with a node ID, the result handler reports the failing schema rule to the model and Archon when validation fails. The model gets one opportunity to retry with only the result tool available. This can cost another model step and remains subject to native step limits. If the retry also fails, the provider still checks any final assistant answer. A missing or invalid answer or an invalid combined result fails the node with `schema_unmet`. Archon does not start an additional correction loop.

## Capability scoping

The provider verifies the effective plugin, skill and MCP inventories before inference. It leaves operator-authored files intact.

- Each named agent gets the node's `skills` plus its own declared skills. Use exact native IDs. Missing skills and unexpected inventory entries stop the turn.
- `allowed_tools` limits the node to named tools. An empty list disables ordinary tools. `denied_tools` and agent `disallowedTools` take priority. Use exact names without globs or argument selectors. Names are matched case-insensitively, with `bash`, `task` and `apply_patch` mapped to `shell`, `subagent` and `patch`. Agent `tools` promotes selected tools out of Code Mode. Operator denials still apply. When OpenCode asks for permission during an unattended turn, the provider rejects the request. The model can continue without that action. Direct tool calls report `refused: true`. Code Mode can return the denial inside the `execute` result.
- `mcp` names a JSON file relative to the checkout or an absolute path. Supply a server map directly or under a single `mcpServers` key. Use letters, digits, underscores and hyphens for server names. Local servers take `command`, `args` and `env`, or native command arrays and `environment`. Remote HTTP(S) servers take `url` and literal `headers`. Variable substitutions, implicit OAuth, Code Mode and unknown options are refused. All selected servers must connect within five seconds.
- Archon native tools run in the host through protocol 8 callbacks. A private per-turn Unix socket binds calls to the owning session and checks arguments against the contract. The host handler validates authored JSON Schema inputs. Tool results and intentional handler errors go to the model. Keep secrets out of both.

In `OPENCODE_CONFIG_CONTENT`, use literal policy selectors for workflow capabilities: the plugin rejects an inline rule if a native environment or file substitution could turn it into an undeclared grant. Native substitutions for provider credentials and model settings still work.

**Use trusted workflows and native configuration.** A higher-priority native grant can initialize an ambient plugin or MCP process before the inventory check rejects the turn. Local MCP commands run with the operator's privileges. Tool restrictions govern tool availability. They provide no operating-system sandbox. Restrict native policy and isolate the host if initialization or filesystem access must be prevented.

The adapter substitutes safe diagnostics for native backend failures in Archon results and logs. OpenCode can itself include a child session's backend error in the parent model's input. Keep credentials out of upstream error responses, tool output, prompts and stored transcripts.

## Protocol 8 reporting and limits

Real activity emits throttled heartbeats. The provider translates permission refusals, compaction, stop reasons, qualified model IDs, measured cost and per-request token usage. Compaction totals can combine several requests, so call details may be partial.

Model discovery uses the installation’s native OpenCode login. Archon receives model IDs, labels and supported reasoning levels. An installation with no available chat models reports `not_connected`. A lookup error reports `failed` with a safe diagnostic. Stored-credential discovery (`user` scope) reports `unsupported`. The provider rejects stored credentials on install-scope lookups and workflow turns.

Background work is `unobserved`. A pending native job may end when its service closes. There is no reliable native turn count. Workflow plugins, hooks, credential binding or rotation, environment injection, spending limits, fallback models, setting-source overrides, sandboxing and container execution are unsupported. The provider uses native OpenCode authentication and reports credential status as `not_checked`.

## Troubleshooting

- A turn fails immediately with no model output: check that OpenCode V2 is on the host's `PATH` and that the workflow's `model` names a `backend/model` reference exactly as your OpenCode configuration spells it, including slashes.
- If a tool reports `refused: true`, review the agent and OpenCode permissions. Set a narrow allow rule for the required resource if the workflow should have access. An `ask` rule results in a refusal during unattended work.
- For a scope error, check exact skill IDs, MCP connectivity, inline configuration conflicts and the native policy. Remove workflow `plugins` declarations.

## Verify

```sh
bun run typecheck
bun run lint
bun test ./test
OPENCODE_V2_BIN=/path/to/v2/opencode bun run test:integration:ci
bun run secret-scan
```

The integration tests start a compiled plugin and real OpenCode processes against an isolated loopback model, not a live provider endpoint. `bun run test:integration:ci` discovers every test in `integration/` so a new test file is picked up without editing a script; the install, release-compatibility and V1/V2 parity cases skip unless their prerequisites are set.

`secret-scan` suppresses trufflehog's raw report by default because verified findings can contain live credentials; set `SECRET_SCAN_VERBOSE=1` when you need the full local output.

For the full suite, check out [Archon v0.20.2](https://github.com/coleam00/Archon/tree/ab9e3062a45bc5dc77533fbad55538b1cc0ed251) as the host and `fdc50f6b22095cf4234b51474e55661910cfc1e4` in a second directory for parity. Use the OpenCode 1.19.6 binary for the bundled adapter and select either 2.4.3 or 2.5.1 for the plugin. [Archon baseline](https://github.com/coleam00/Archon/tree/fdc50f6b22095cf4234b51474e55661910cfc1e4) · [OpenCode releases](https://github.com/anomalyco/opencode/releases)

```sh
bun install --cwd /path/to/Archon-0.20.2 --frozen-lockfile --filter @archon/cli --ignore-scripts
bun install --cwd /path/to/Archon-parity-baseline --frozen-lockfile --filter @archon/cli --ignore-scripts
ARCHON_HOST_ROOT=/path/to/Archon-0.20.2 \
ARCHON_BASELINE_ROOT=/path/to/Archon-parity-baseline \
OPENCODE_V1_BIN=/path/to/1.19.6/opencode \
OPENCODE_V2_BIN=/path/to/2.5.1/opencode \
bun run test:integration
```

On macOS and Linux the V1 fixture uses an isolated `PATH`. Its SDK stops the server it started. The isolation prevents Archon 0.17.1's optional port lookup from killing a client connected to that server during teardown.

The differential compares against Archon's bundled V1 adapter across a tool turn, cross-process resume, structured submission, model selection, system instructions, usage and stop reason. It also checks two deliberate corrections: the bundled adapter can echo the user prompt as assistant text and omits the structured answer stored by V1, while this plugin returns the assistant's own text and the validated structured answer. The approved parity scope is recorded in the [parity design](docs/superpowers/specs/2026-11-29-opencode-provider-design.md).

On pushes to `main` and pull requests, CI runs the full integration suite with OpenCode 2.4.3 and 2.5.1 on both macOS arm64 and Linux x86_64. Each job verifies the release archive checksums and CLI versions, installs the compiled provider through Archon, and compares it with the bundled V1 adapter. CI also runs typecheck, lint and unit tests on Bun 1.3.14, and scans the full git history with checksum-pinned gitleaks and trufflehog (verified findings). [CI workflow](.github/workflows/ci.yml)

The vendored provider contract comes directly from the pinned Archon v0.20.2 host tree. Regenerate it with `scripts/vendor-contract.sh /path/to/Archon`. Its upstream MIT notice accompanies the archive in [vendor/ARCHON-LICENSE](vendor/ARCHON-LICENSE).

## License

MIT — see [LICENSE](LICENSE). The vendored Archon provider contract is also MIT licensed ([vendor/ARCHON-LICENSE](vendor/ARCHON-LICENSE)).
