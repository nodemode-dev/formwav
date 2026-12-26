# Branching Model

The branch structure for FormWav. The project is maintained by its owner and co-owner with agents doing much of the work, so the process is light: one protected release branch, short-lived work branches, and every change landing through a pull request merged with a merge commit.

## The branches

```
main ──────●──────────●──────────●──────── protected, always releasable, tagged v*.*.*
            \        /  \        /
             fix/...      feat/...           work branches, short-lived,
                                             deleted after merge
```

| Branch | Role | Rules |
|---|---|---|
| `main` | The release branch, releasable at any commit | Protected. No direct pushes, no force-push. Only receives pull requests. Every release is tagged `vX.Y.Z` on main by formcompiler's draft release. |
| `feat/<topic>-<x.y.z>` | New capability | Branch from `main`, pull request back to `main`. |
| `fix/<topic>-<x.y.z>` | Bug fix | Branch from `main`, pull request back to `main`. |
| `docs/<topic>` | README, wiki, BUILD_NOTES only | Branch from `main`, pull request back to `main`. |
| `chore/<topic>` | Tooling, scripts, dependencies, CI | Branch from `main`, pull request back to `main`. |
| `compile_vX.Y.Z` | Reserved for formcompiler | Created or moved only by `formai-build`. Never create or push one by hand. |

Recent examples from the history: `fix/plugin-editor-live-2.48.0`, `feat/android-suite-2.46.0`, `fix/ffmpeg-7.1.5-3`.

## Workflow

1. `git switch main && git pull`, then `git switch -c fix/<topic>-<x.y.z>`.
2. Read the HASHOUT log entries for the area, make hand-made surgical edits, and add a log entry.
3. Commit in small steps. Message format: Conventional Commits with the version in the summary, for example `fix(plugins): ... (2.48.0)`. nodemode-ai's own work has one author and committer, `nodemode-ai <mackin@nodemode.ai>`. A contributor, and any chat or agent working for one, commits under the contributor's own name and GitHub email; nobody re-authors, re-signs, squashes or rebases another person's commits. No attribution trailers; no emoji.
4. The last commit of a release branch is `chore(release): <version>, <summary>`, moving every version site together (listed in the wiki's Releasing page).
5. For nodemode-ai's own work, `fpush` signs the commits, opens the pull request into `main` and merges it with a **merge commit** once `checks` passes. Never squash and never rebase-merge, so each commit and its signature stay.
6. Delete the branch after the merge.

## Versioning and tags

Versions read `major.middle.minor`: the middle 0 to 99, the minor 0 to 9. Tags read `v` then three dot-separated integers, always with dots, never underscores or hyphens inside the version (`v2.48.1`). Tags live on `main` only and come from the draft release formcompiler opens after `formai-build` starts it.

## GitHub protection settings

Set once in the GitHub UI under Settings, Branches (or a ruleset):

- Default branch: `main`
- `main`: require a pull request before merging, require the `checks` workflow's jobs as status checks, allow merge commits only, block force pushes, block deletions

## The wiki

Edit pages in `.docs/wiki/` on a `docs/*` branch. `.github/workflows/wiki.yml` publishes the folder to the GitHub wiki on every push to `main` that touches it. The GitHub wiki needs one page created by hand once before the first publish.
