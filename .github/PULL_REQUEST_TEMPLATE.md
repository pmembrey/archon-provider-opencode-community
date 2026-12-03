## Problem

## Change

## States and assumptions

- External states/producers considered (list every state and event source, not
  only the reported one):
- Contract sources used for fixtures and stubs (documentation link or recorded
  real output):
- Unverified assumptions and how the riskiest one was checked:

## Tests

Follow the commands and scopes in `AGENTS.md` ("Commands") rather than this
list. Tick what applies and mark the rest N/A.

- [ ] Behaviour changed: a regression test fails on the parent commit and
      passes after the change
- [ ] Behaviour changed: negative, typed, and malformed inputs are covered
- [ ] `bun run typecheck`, `bun run lint`, `bun test ./test` pass
- [ ] Provider, runtime, plugin, session, event, or configuration behaviour
      changed: the full integration suite required by `AGENTS.md` passed (the
      CI subset alone is not sufficient)
- [ ] Shell scripts changed: `shellcheck`; workflow files changed: `actionlint`
- [ ] Docs-only change: the regression and malformed-input items are marked
      N/A
