# AGENTS.md

Guidance for coding agents working in this repository. Read it before changing
the provider runtime, the embedded OpenCode plugin, release automation, or the
security boundary around workflow capabilities.

## Read first

- `README.md` for installation, supported versions, and operator behavior.
- `docs/superpowers/specs/2026-11-29-opencode-provider-design.md` for the
  approved parity scope and deliberate differences from Archon's bundled
  adapter.
- `docs/superpowers/plans/2026-11-29-provider-port.md` for the work breakdown.

## Commands

Run these before claiming a change is complete:

```sh
bun run typecheck
bun run lint
bun test ./test
bun run test:integration:ci
bun run secret-scan
```

Run the full integration suite when touching provider, runtime, plugin, session,
event, or configuration behavior:

```sh
ARCHON_HOST_ROOT=/path/to/Archon-0.19.0 \
ARCHON_BASELINE_ROOT=/path/to/Archon-parity-baseline \
OPENCODE_V1_BIN=/path/to/v1/opencode \
OPENCODE_V2_BIN=/path/to/v2/opencode \
bun run test:integration
```

Run `actionlint` on workflow changes and `shellcheck` on shell scripts.
`initial-scan.json`, `dist/`, and `node_modules/` are not source files.

## Hard rules

- Do not stub, half-implement, or leave "later" work. Finish the behavior and
  its tests.
- Fail closed on capability scope, credentials, structured-output transport,
  and schema validation. A turn that cannot prove its scope must not run.
- Never commit credentials, local model keys, `dist/`, or review artifacts.
- Do not hand-edit the vendored Archon contract; regenerate it with
  `scripts/vendor-contract.sh`.
- Keep the plugin compatible with the pinned `@opencode/client` and the
  supported OpenCode 2.x range. Do not widen the version gate without testing
  the new range.

## Stateful integrations: build the state machine first

The most common failure in this project is fixing the reported sequence while
missing adjacent lifecycle transitions. Green tests only prove the paths that
were written.

Before changing stateful runtime/plugin behavior:

1. Write the states and invariants. For the plugin turn lifecycle, the active
   turn must exist exactly while a prompt is running; a queued prompt is a
   decision, not a state change; state must be retired on every terminal path.
2. Enumerate transitions: queue, deliver, start, step, submit, succeed, fail,
   interrupt, idle, synthetic follow-up, cancellation, re-prompt, resume,
   concurrent sessions/agents.
3. Probe the real system before relying on mocks. Mocks encode assumptions;
   real OpenCode/Archon behavior is the specification.
4. Add a regression test that fails on the parent commit, then make it pass.
5. Test the reverse order and neighboring transitions of the reported case.
6. State residual boundaries explicitly instead of implying completeness.

These checks apply to any external boundary, not only the runtime: an HTTP API,
a CLI, the filesystem, or a JSON payload. A shell script that reads a release
state has the same state machine as a turn lifecycle.

### OpenCode lifecycle facts already learned

- The session `prompt` hook runs when a prompt is **queued**, not when it is
  delivered. Do not revoke or reset a running turn in that hook. Record the
  queued message and apply its tagged/untagged decision only when it appears in
  a request context.
- A tagged prompt activates only when its message is delivered, even when the
  session has no Archon state yet. Queuing a tagged prompt behind an ordinary
  turn, or cancelling it before delivery, must not change that running turn.
- One model request can contain several newly delivered prompts (steering).
  Consume all of them in message order and apply the last one's decision.
- `experimental.idle` runs after the final model step when there is no pending
  input. It does not run after failure or interruption. Retire active state
  there, and also from terminal execution events; preserve queued prompts for
  delivery.
- Remove the matching pending entry on `session.inbox.cancelled`, and clear
  both active and queued state on `session.deleted`. A long-lived service
  otherwise leaks entries for prompts that never produce a request.
- A completed structured turn must not leave its submitted state behind.
  Later `session.synthetic` or operator work in the same session gets ordinary
  tools, not the "finish the turn" instruction.
- The provider normally starts one `opencode serve` process per turn/agent.
  Multiplexing is still a requirement: plugin state is per session, never a
  process-global `activeSession`/`submitted`/`transport` slot.
- A result tool must be available only to the session that owns the active
  turn. Unrelated or child sessions must not inherit it.

## External contracts and boundaries

Before changing code that reads an external system, write down its states and
the evidence for each one:

1. Enumerate the documented states, not the ones your stub implements. Link the
   API/CLI documentation next to the code or fixture. For example, GitHub's
   release-by-tag endpoint returns 404 for a draft; a fixture that returns 200
   for drafts encodes an assumption, not the contract.
2. Derive fixtures from that documented contract or a recorded real response.
   State where the fixture's behavior comes from. If you cannot cite it, probe
   the real system before relying on the fixture.
3. Validate type fidelity at the boundary. JSON `"false"` and `false` are
   different values; validate the type and only then convert to text. Apply the
   same rule to numbers, nulls, and missing fields.
4. Decide input sets once, validate once, and carry that one representation.
   Never validate one list and pass a different glob or query downstream:
   validation and creation must use the same files.
5. List every producer and consumer of the state you touch, not only the one in
   the report: subagent, operator shell, background job, timeout promotion,
   Code Mode, retry, resume.
6. Record unverified assumptions in the PR and verify the riskiest one before
   claiming completion. "The stub agrees" is not verification.

## Release and CI safety

- Preflight all existing release assets, including `checksums.txt`, before
  uploading any missing file. A retry must never publish a binary whose
  checksum file already differs.
- A release lookup must list releases including drafts, then count matches for
  the requested tag. Zero matches is the only state that permits
  `release create`; an empty repository list is not required, because other
  releases may exist.
- Exactly one match must resolve to a valid positive numeric release ID before
  any write. Use that ID for inventory reads and validate the draft flag as a
  JSON boolean. Creating a release is itself a mutation, so the
  no-writes-before-resolution rule applies to every other path.
- Multiple matches, an unusable ID, or a failed lookup must stop before any
  create, upload, or edit. A failed lookup is not absence, and a draft is not a
  missing release. If multiple releases match the tag, stop before calling
  `gh release upload` or `gh release edit`.
- Validate every local entry once, including broken symlinks, and create the
  release from that validated list rather than a second glob.
- Resolve a release tag to one commit SHA, build and publish from that SHA, and
  re-resolve immediately before publishing. Use `--verify-tag`.
- Treat a published release as immutable. Drafts may be replaced; a published
  asset is only added when missing or identical.
- When changing shell automation, simulate failure ordering with stubs. Do not
  assume the happy path or that a later step can undo an earlier side effect.
- Pin third-party actions to commit SHAs and verify downloaded tool checksums.

## Review and delivery

- Work on an isolated branch for one concern. Do not mix unrelated fixes.
- Write commits that explain the problem, the fix, and the tests.
- Before asking for review, run a red-team pass over your own diff:
  - What transitions did I not test?
  - What happens on failure, interruption, cancellation, and re-prompt?
  - Does the new test fail on the parent commit?
  - Did I verify the real system, or only a mock?
  - Which external contract state am I assuming, and where is it documented?
  - Which validated representation did I re-derive somewhere else?
  - Which typed or malformed values does the boundary reject?
- If a reviewer finds a missed case, do not only patch that sequence. Update
  the state-machine matrix and test the adjacent cases before replying.
- A green suite over your own stub proves the stub, not the system.
