# GHtoGL

Mirror GitHub repositories to GitLab for free.

GitLab's built-in pull mirroring (GitHub → GitLab) needs a Premium or Ultimate
plan. GHtoGL does the same job from the GitHub side: a GitHub Action fetches
your branches and tags and pushes them to GitLab. GitHub stays the primary,
GitLab is the backup.

- One repository or all of them, from a single workflow
- Auto-discovers your repositories; choose per repository whether it syncs,
  with a default for everything else
- Propagates force-pushes and branch/tag deletions
- Can create missing GitLab projects for you
- Tokens never appear in URLs, process arguments or git config
- Works with self-hosted GitLab and GitHub Enterprise Server

It mirrors Git data only: not issues, pull requests, releases, wikis or
Actions secrets.

## Mirror one repository

1. Create an empty project on GitLab with the same name as the GitHub repository.
2. On GitLab, create an access token with the `write_repository` scope
   (Edit profile → Access tokens).
3. On GitHub, add it as a repository secret named `GITLAB_TOKEN`
   (Settings → Secrets and variables → Actions).
4. Add `.github/workflows/mirror-gitlab.yml` ([example](examples/single-repo.yml)):

```yaml
name: Mirror to GitLab
on:
  push:
  delete:
  workflow_dispatch:
concurrency:
  group: mirror-gitlab
jobs:
  mirror:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: jacks3tr/GHtoGL@v1
        with:
          gitlab-token: ${{ secrets.GITLAB_TOKEN }}
          gitlab-namespace: your-gitlab-user-or-group
```

5. Run it once from the Actions tab for the initial sync.

GitLab protects the default branch of every project, which blocks force-pushes
to it. If you rewrite history on GitHub, either allow force-push on the
protected branch in GitLab (Settings → Repository → Protected branches) or use
`manage-gitlab: true`, which removes the protection for you.

## Mirror all your repositories

One workflow in one repository mirrors everything, on a schedule. Nothing has
to be added to the repositories being mirrored.

1. GitLab token with the `api` scope → secret `GITLAB_TOKEN`.
2. GitHub token that can read your repositories → secret `GH_MIRROR_TOKEN`.
   A fine-grained token with read-only **Contents** and **Metadata** on all
   repositories is enough.
3. Copy [examples/all-repos.yml](examples/all-repos.yml) to
   `.github/workflows/mirror-gitlab.yml` and
   [examples/repos.txt](examples/repos.txt) next to it at the repository root.

### Choosing what syncs

Every discovered repository is in one of three states:

| State | How to set it | Result |
| --- | --- | --- |
| Follow default | not listed in `repos.txt` | synced if `default-sync: true`, skipped if `false` |
| Always sync | `owner/repo` | synced, whatever the default is |
| Never sync | `!owner/repo` | skipped, whatever the default is |

`default-sync` is your personal preference; a line in `repos.txt` always wins.

```text
# repos.txt
me/important-project                 # always sync
me/website = my-group/sites/website  # always sync, to a specific GitLab project
!me/scratchpad                       # never sync
```

So "sync everything except a few" is `default-sync: true` plus some `!` lines,
and "sync only what I pick" is `default-sync: false` plus a list of names.
New repositories are picked up automatically on the next run.

Forks are left out of discovery unless `include-forks: true`; archived
repositories are included unless `include-archived: false`. Empty repositories
are skipped. Each run ends with a summary table of what was mirrored, skipped
and failed.

Use the manual trigger with **dry-run** ticked to preview a change to your
settings before it touches GitLab.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `gitlab-token` | required | GitLab token. `write_repository`, or `api` with `manage-gitlab`. |
| `gitlab-namespace` | | GitLab user or group that receives the mirrors. Optional if every entry has an explicit target. |
| `gitlab-url` | `https://gitlab.com` | GitLab instance. |
| `github-token` | workflow token | Read access to GitHub. The workflow token only covers the current repository. |
| `repos` | current repository | Per-repository settings, one per line (same format as `repos.txt`). |
| `repos-file` | | File with per-repository settings. Needs `actions/checkout` first. |
| `discover-owner` | | GitHub user or organisation to discover repositories from. |
| `default-sync` | `true` | Whether unlisted discovered repositories sync. |
| `include-forks` | `false` | Include forks in discovery. |
| `include-archived` | `true` | Include archived repositories in discovery. |
| `manage-gitlab` | `false` | Create missing projects, remove branch protection, align the default branch. |
| `visibility` | `private` | Visibility of created projects. |
| `prune` | `true` | Delete branches and tags that are gone from GitHub. |
| `force` | `true` | Overwrite rewritten branches and tags. |
| `lfs` | `false` | Also copy Git LFS objects. |
| `dry-run` | `false` | Report what would be pushed without changing anything. |

## Things to know

- **It is a replica.** With `prune` and `force` on, a deleted branch or a bad
  force-push on GitHub is copied to GitLab on the next run. Set both to `false`
  if you want GitLab to keep everything it has ever received.
- **`manage-gitlab` removes branch protection** on the GitLab mirror. Do not
  point it at a GitLab project people push to directly.
- **GitLab CI.** If a repository contains `.gitlab-ci.yml`, GitLab runs
  pipelines on the mirror. Disable CI/CD on the project if that is unwanted.
- **Scheduled workflows pause** after 60 days without activity in the
  repository that holds the workflow. GitHub emails you; re-enable it from the
  Actions tab.
- **Git LFS.** GitLab rejects pushes that reference missing LFS objects, so
  repositories using LFS need `lfs: true`.

## Running it elsewhere

`mirror.sh` is a plain Bash script configured by environment variables (the
input names in upper case with underscores, e.g. `GITLAB_NAMESPACE`, `REPOS`,
`DEFAULT_SYNC`), so it also runs from cron or any other CI:

```bash
GITLAB_TOKEN=... GITHUB_TOKEN=... GITLAB_NAMESPACE=me REPOS=me/project bash mirror.sh
```

It needs `git` and `base64`, plus `curl` and `jq` for discovery or `manage-gitlab`.

## Development

```bash
bash tests/run.sh
```

The tests use local bare repositories in place of GitHub and GitLab and a stub
`curl` in place of their APIs, so they need no network or accounts.

## License

[MIT](LICENSE)
