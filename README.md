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
- Works with self-hosted GitLab and GitHub Enterprise Server (Action and `mirror.sh`)

It mirrors Git data only: not issues, pull requests, releases, wikis or
Actions secrets.

## Quick start

Everything is done from one page, with no files to edit and no terminal.

1. Open **<https://jacks3tr.github.io/GHtoGL/>**
   ([or look around with sample data first](https://jacks3tr.github.io/GHtoGL/?demo)).
2. Follow the two boxes on the page to create a GitHub token and a GitLab
   token, and paste each one in. The page links straight to both token forms.
3. Press **Set up**.
4. Choose which repositories to sync, press **Save**, then **Sync now**.

Set up creates a private `mirror-control` repository on your GitHub account,
stores both tokens in it as encrypted secrets, and adds a workflow that
mirrors your chosen repositories to GitLab every 6 hours. Nothing syncs until you
choose it. Come back to the page any time to change what syncs, run a sync, or
see whether the last one worked.

The rest of this document covers how it works and how to set it up by hand.

## Mirror one repository by hand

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

## How the settings page works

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
`<your namespace>/<name>`.

So "sync everything except a few" is Automatic sync on plus a few "Never
sync", and "sync only what I pick" is Automatic sync off plus a few "Always
sync". New repositories are picked up on the next run.

Saving commits your choices as `ghtogl.json` in the `mirror-control`
repository, where the workflow reads them through `config-file`.

### What the page does with your tokens

The page is static files ([docs/](docs/)) with no server behind it. Your
tokens go only to `api.github.com` and to your GitLab instance.

- The **GitHub token** is a fine-grained personal access token for all
  repositories with read and write access to Contents, Workflows, Secrets,
  Actions and Administration (note: Administration write includes repository
  settings and deletion). The page uses it to create `mirror-control`,
  write the workflow and settings, store the secrets and start a sync. It is
  also stored as the `GH_MIRROR_TOKEN` secret, which the workflow uses to read
  your repositories.
- The **GitLab token** is a legacy token with the `api` scope, stored as the
  `GITLAB_TOKEN` secret.
- "Keep me signed in on this device" is off by default. Ticking it stores the
  GitHub token in browser `localStorage` for this origin — leave it unticked on
  a shared computer, or self-host `docs/` on your own domain.

This is a broad GitHub token, chosen so that setup is one step. If you prefer
least privilege, set things up by hand as described below, give the workflow a
separate read-only `Contents` token, and pin `uses: jacks3tr/GHtoGL@<commit-sha>`.

Secrets are encrypted in the browser with the vendored
[tweetnacl](https://github.com/dchest/tweetnacl-js) and
[blakejs](https://github.com/dcposch/blakejs) libraries before they are sent
to GitHub.

## Mirror all your repositories by hand

The same result without the setup button:

1. Create a repository to hold the workflow and your settings.
2. Add a GitLab legacy token with the `api` scope as the secret `GITLAB_TOKEN`
   (see [GitLab tokens](#gitlab-tokens)).
3. Add a GitHub token that can read your repositories as the secret
   `GH_MIRROR_TOKEN`. A fine-grained token for all repositories with read-only
   **Contents** is enough.
4. Copy [examples/all-repos.yml](examples/all-repos.yml) to
   `.github/workflows/mirror-gitlab.yml` and set `gitlab-namespace`.
5. Add a `ghtogl.json` as shown below.

`ghtogl.json` is plain JSON ([example](examples/ghtogl.json)):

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

With automatic sync off, the workflow only processes explicit choices. It
skips repository discovery, so unlisted repositories stay out of the summary.
Each source needs a unique GitLab destination. If two sources resolve to the
same project, the run stops before writing to GitLab.

Empty repositories and unchanged Git mirrors are skipped. For updates, Git
fetches file contents on demand when the source supports partial fetches.
With **lfs** enabled, each run scans the full history and copies missing LFS
objects even when branches and tags already match.

Each run ends with a summary of what was mirrored, up to date, skipped and
failed. Use the manual trigger with **dry-run** ticked to preview changes.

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
- **GitHub Actions minutes.** Private repositories draw from GitHub's monthly
  allowance (2,000 free minutes/month on GitHub Free), and every job is billed
  in whole-minute increments. With LFS off, unchanged repositories are skipped
  before fetching. At one minute per run, the default 6-hour schedule uses
  ~122 minutes/month. Change the cron
  expression to daily (~30 minutes/month) if you want even lower usage, or use
  a public control repository (unlimited minutes) if you do not mind repository
  names in `ghtogl.json` being public.
- **Token expiration.** GitHub fine-grained tokens default to 30 days and GitLab
  caps personal access tokens at 1 year. Refresh them with **Update tokens** on
  the settings page (or in repository secrets) before they expire.
- **Repository names like `.github`.** GitLab rejects project paths starting or
  ending with `.`, `-` or `_`. Exclude those repositories or map them to an
  explicit GitLab target (for example `me/.github = me/dot-github`).
- **Git LFS.** GitLab rejects pushes that reference missing LFS objects, so
  repositories using LFS need `lfs: true`.

## Running it elsewhere

`mirror.sh` is a plain Bash script configured by environment variables (the
input names in upper case with underscores, except `visibility` which is
`GITLAB_VISIBILITY` — e.g. `GITLAB_NAMESPACE`, `REPOS`, `DEFAULT_SYNC`), so it
also runs from cron or any other CI:

```bash
GITLAB_TOKEN=... GITHUB_TOKEN=... GITLAB_NAMESPACE=me REPOS=me/project bash mirror.sh
```

It needs Bash 4+, Git 2.31+ and `base64`, plus `curl` and `jq` for discovery,
`config-file` or `manage-gitlab`.

## Development

```bash
bash tests/run.sh
```

The tests require Git LFS. They use local bare repositories in place of GitHub
and GitLab and a stub `curl` in place of their APIs, so they need no network
or accounts.

## License

[MIT](LICENSE)
