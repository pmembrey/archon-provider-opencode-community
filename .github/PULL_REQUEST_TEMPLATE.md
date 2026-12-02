## Problem

## Change

## States and assumptions

- External states/producers considered (list every state and event source, not
  only the reported one):
- Contract sources used for fixtures and stubs (documentation link or recorded
  real output):
- Unverified assumptions and how the riskiest one was checked:

## Tests

- [ ] The regression test fails on the parent commit
- [ ] Negative, typed, and malformed states are covered
- [ ] One validated input representation is carried through (no re-derived
      globs or queries)
- [ ] `bun run typecheck`, `bun run lint`, `bun test ./test` pass
- [ ] `bun run test:integration:ci` passes when provider, runtime, plugin, or
      event behavior changed
