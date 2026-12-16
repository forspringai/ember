# Merging Ember's updates into this copy

This copy is `forspringai/ember`, a fork of `nyllon-software/ember`, with the partner layer on top of it
([the layer and its hooks](forspring-layer.md)). The layer is built to merge cheaply: its code is in new
files, and its edits to Ember's own are the small hooks in the layer's hook table.

## Merging

```sh
git remote add upstream https://github.com/nyllon-software/ember.git   # once
git fetch upstream
git switch -c sync-upstream-<date> main
git merge upstream/main
```

A conflict is almost always in one of the files the hook table names, at a hook, or in the two lists that
every Ember change to migrations touches (`MIGRATIONS` in `apps/worker/src/migrations.ts`). Resolve it by
taking Ember's side and putting the hook back as the hook table describes it. Never edit a migration that
has been released: ours is `0500_...`, far from Ember's numbers, so it never collides with a new one.

## Checking the merge

1. Every row of the hook table still has its edit: `git grep -n "partner layer\|this.wall\|wall\." apps/worker/src`
   lists them. A row you can't find is a hook upstream moved or removed.
2. The tripwire test, which fails naming the hook that is gone and what a partner would then see:

   ```sh
   pnpm --filter @ember/worker exec vitest run test/forspring-layer.test.ts test/partner-events-layer.test.ts test/partner-pairs-layer.test.ts
   ```

3. The layer's own suites, then Ember's, then the build, as `AGENTS.md` asks:

   ```sh
   pnpm --filter @ember/worker exec vitest run test/partner-wall.test.ts test/partner-outside.test.ts test/partner-pairs.test.ts
   pnpm typecheck && pnpm test && pnpm build
   ```

4. If the merge touched broadcasts, presence, storage queries or the message timeline, `pnpm perf --quick`
   on `main` and on the merge, and `pnpm perf compare` (`perf/README.md`).

Run the tests on a build box, never on a laptop. Don't deploy from the merge branch before it is green and
reviewed; the deploy is in the private deploy repository.

## When upstream adds a way to list people or give out rooms

The layer walls the lists and grants Ember has now. A new one is a hole until it is walled: read each
merged change that adds a query over `users` or `memberships`, or a statement that inserts memberships
for everyone, and add it to the hook table with a test in `partner-wall.test.ts`. Most changes to rooms
need nothing, since a partner reaches a room only by being a member of it.

## A table rebuild upstream

SQLite can't drop or change a column in place, so if upstream ever rebuilds `users` (a new table, rows
copied, the old one dropped), the copy has to carry `partner`, `owner_id` and `rooms_picked` across, or
every partner becomes an ordinary member who sees everyone. After any merge with a migration that touches
`users`, read it for that, and let the tripwire test (`forspring-layer.test.ts`) and
`partner-wall.test.ts` run against the merge.
