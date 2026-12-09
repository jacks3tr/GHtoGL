# GHtoGL

Mirror GitHub repositories to GitLab for free.

GitLab's built-in pull mirroring (GitHub → GitLab) needs a Premium or Ultimate
plan. GHtoGL does the same job from the GitHub side: a GitHub Action fetches
your branches and tags and pushes them to GitLab. GitHub stays the primary,
GitLab is the backup.

- One repository or all of them, from a single workflow
- Auto-discovers your repositories; choose per repository whether it syncs,
  with a default for everything else
- A settings page to manage it all, with no server to run
- Propagates force-pushes and branch/tag deletions
- Can create missing GitLab projects for you
- Tokens never appear in URLs, process arguments or git config
- Works with self-hosted GitLab and GitHub Enterprise Server

It mirrors Git data only: not issues, pull requests, releases, wikis or
Actions secrets.

## Mirror one repository

1. Create an empty project on GitLab with the same name as the GitHub repository.
2. On GitLab, create a [personal access token](https://gitlab.com/-/user_settings/personal_access_tokens):
   choose **Generate token → Legacy token** and tick the `write_repository`
   scope (see [GitLab tokens](#gitlab-tokens)).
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

1. Pick a repository to hold the workflow and your settings (a private
   `mirror-control` repository works well).
2. GitLab legacy token with the `api` scope → secret `GITLAB_TOKEN`
   (see [GitLab tokens](#gitlab-tokens)).
3. GitHub token that can read your repositories → secret `GH_MIRROR_TOKEN`.
   A fine-grained token with read-only **Contents** and **Metadata** on all
   repositories is enough.
4. Copy [examples/all-repos.yml](examples/all-repos.yml) to
   `.github/workflows/mirror-gitlab.yml` and set `gitlab-namespace`.
5. Open the settings page, choose what syncs and save.

### Settings page

**<https://jacks3tr.github.io/GHtoGL/>** ([try it with sample data](https://jacks3tr.github.io/GHtoGL/?demo))

The page lists your repositories and lets you set each one to:

| Setting | Result |
| --- | --- |
| Follow personal preferences | synced if **Automatic sync** is on, skipped if it is off |
| Always sync | synced, whatever your personal preference is |
| Never sync | skipped, whatever your personal preference is |

Under **Personal preferences** you choose whether repositories sync
automatically by default and whether forks and archived repositories are
included. A repository's own setting always takes priority. An "Always sync"
repository can also be sent to a specific GitLab project instead of
`gitlab-namespace/<name>`.

So "sync everything except a few" is Automatic sync on plus a few "Never
sync", and "sync only what I pick" is Automatic sync off plus a few "Always
sync". New repositories are picked up on the next run.

Saving commits the settings as `ghtogl.json` in your control repository, where
the workflow reads them through `config-file`. The page is a single static
file ([docs/index.html](docs/index.html)) with no server behind it: it talks
only to `api.github.com`, using a token you paste in. That token needs
**Metadata: read** on all repositories and **Contents: read and write** on the
control repository; it stays in your browser, and is only stored if you tick
"Remember on this device". You can also open `docs/index.html` straight from a
clone instead of using the hosted copy.

### Without the page

`ghtogl.json` is plain JSON ([example](examples/ghtogl.json)) and can be edited
by hand:

```json
{
  "owner": "me",
  "default_sync": true,
  "include_forks": false,
  "include_archived": true,
  "repos": {
    "me/important-project": { "sync": true },
    "me/website": { "sync": true, "target": "my-group/sites/website" },
    "me/scratchpad": { "sync": false }
  }
}
```

The same choices can be made with action inputs alone: `discover-owner`,
`default-sync`, and a `repos` list or `repos-file`
([example](examples/repos.txt)) where `owner/repo` means always sync,
`owner/repo = namespace/project` sets a target and `!owner/repo` means never
sync.

Empty repositories are skipped. Each run ends with a summary table of what was
mirrored, skipped and failed. Use the manual trigger with **dry-run** ticked to
preview a settings change before it touches GitLab.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `gitlab-token` | required | GitLab token. `write_repository`, or `api` with `manage-gitlab`. |
| `gitlab-namespace` | | GitLab user or group that receives the mirrors. Optional if every entry has an explicit target. |
| `gitlab-url` | `https://gitlab.com` | GitLab instance. |
| `github-token` | workflow token | Read access to GitHub. The workflow token only covers the current repository. |
| `repos` | current repository | Per-repository settings, one per line (same format as `repos.txt`). |
| `repos-file` | | File with per-repository settings. Needs `actions/checkout` first. |
| `config-file` | | JSON settings file written by the settings page. Needs `actions/checkout` first. Its values win over the four inputs below. |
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

## GitLab tokens

Create the token at
[User settings → Access → Personal access tokens](https://gitlab.com/-/user_settings/personal_access_tokens).
The **Generate token** button offers two kinds:

- **Legacy token** – the kind with scope checkboxes, and the one GHtoGL is
  tested with. Tick `api` if you use `manage-gitlab`, otherwise
  `write_repository`.
- **Fine-grained token** – per-resource permissions. Pushing needs
  **Code → Push**; the permissions `manage-gitlab` needs have not been worked
  out yet, so use a legacy token with it for now.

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
