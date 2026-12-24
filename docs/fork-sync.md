# Sync the Copilot API fork

The fork tracks `caozhiyuan/copilot-api` on `dev`. Keep published history intact by [merging upstream](https://docs.github.com/en/pull-requests/how-tos/work-with-forks/syncing-a-fork). Run these commands at the repository root with current Git and Bash (Git Bash on Windows).

## Preview

```sh
git fetch origin dev
git fetch upstream dev
bash scripts/check-upstream.sh origin/dev upstream/dev
```

The script compares committed refs and defaults to `HEAD` and `upstream/dev`. It lists paths changed on both sides, including clean auto-merges that deserve review. [Git merge-tree](https://git-scm.com/docs/git-merge-tree) simulates the merge without changing the index or checkout. Exit 0 means clean, 1 means conflicts, and other statuses indicate errors. The printed tree ID can include conflict markers.

## Resolve and verify

In a clean checkout on `dev`, fast-forward to the fork tip and start the merge. These repository-local settings let [Git rerere](https://git-scm.com/docs/git-rerere) remember resolutions across syncs in this clone. Leave automatic staging off so each reused resolution gets reviewed.

```sh
git switch dev
git merge --ff-only origin/dev
git config --local rerere.enabled true
git config --local rerere.autoUpdate false
git merge --no-ff --no-commit upstream/dev
git diff --name-only --diff-filter=U
git rerere diff
```

Resolve each conflict and stage reviewed paths individually. If a reused resolution is wrong, run `git rerere forget -- <path>` while it is still unmerged and resolve it manually. Use `git merge --abort` to abandon an in-progress attempt.

- Keep personal credential validation and the route allowlist in [personal-copilot-auth.ts](../src/lib/auth/personal-copilot-auth.ts). Reserved keys must never fall through to shared lookup, even on public paths. Ordinary keys must still follow upstream policy.
- Keep account selection and retries outside the main request bodies in [Copilot services](../src/services/copilot/). This preserves upstream line structure for attachment, streaming and fallback changes. Verify isolation, revocation, retries and full replay on lost continuation.
- Keep fork setup in [personal-copilot.md](guides/en/personal-copilot.md). Link from shared guides instead of appending large sections near moving upstream text.

Inspect `git diff --cached upstream/dev` for unexpected fork changes. Use the versions in [CI setup](../.github/actions/setup-workspace/action.yml) and an LF checkout. Follow [repository verification](../AGENTS.md) and review the test summaries before committing.

```sh
git diff --cached --check
bun install --frozen-lockfile
bun run lint:all
bun run typecheck:all
bun run test:full > ../copilot-sync-tests.log 2>&1
bun run build
```

After the checks pass, commit the merge and push to `origin/dev`. Verify the remote checks and run the preview again after fetching both remotes. Zero upstream-only commits confirms the fork contains the fetched upstream tip.
