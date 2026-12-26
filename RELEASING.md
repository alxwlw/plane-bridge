# Releasing

How a maintainer cuts a release of an app in `apps/`.

## Versions

Each app under `apps/` has its own SemVer version in `apps/<app>/package.json`. The shared packages `plane-app` and
`plane-kit` are not released on their own: they ship inside the images, so a new version of either one raises at
least the patch of every app that uses it. `packages/release` is the release tool and is never in an image;
`packages/plane-fake` is for tests and is never in an image.

There are no pre-releases: an app version is `X.Y.Z`. `:main` is the image to try before a release.

While at `0.x`, a breaking change to configuration (a tenant key, an environment variable, a default, a route)
raises the minor, and its changeset starts with **Breaking:** and says how to upgrade. Anything else raises the
patch.

## Changesets

A change a user of an app will notice ships with a file in `.changeset/`, in the same PR:

```sh
pnpm changeset --patch @alxwlw/plane-hooks -m 'What changed, as the user of the app sees it.'
```

- The text becomes the app's release notes. One change that several apps show is one changeset that names them all.
- A change in `plane-kit` or `plane-app` names the apps whose users notice it. A changeset that names only the
  shared package still releases every app that uses it, with nothing but "Updated dependencies" in the notes.
- Tests, CI and refactoring need no changeset.

`pnpm changeset status` shows what is waiting. `changeset publish` and `changeset git-tag` are not used: the images,
the tags and the GitHub Releases are made by the `release` workflow.

## Image tags

`:<version>` always, plus `:X.Y` and `:latest`, unless a newer release of the app already has them. Every push to
`main` that changes an app or a package it ships also publishes that app's `:main` and `:<commit sha>`. Users are
pointed at `:X.Y`: each app's README names it in its `## Image` section.

GitHub shows one "Latest" Release per repository. A Release that does not move its app's `:latest` image tag (a
backport, an older version) is created with `--latest=false` and never takes the badge; among the
Releases that do, the one created last holds it.

## Cutting a release

1. `pnpm run release:version` in a branch: the waiting changesets become the new `version` and the top section of
   `CHANGELOG.md` of each app they name, and are deleted. Every app with a waiting changeset is released. Read the
   notes, edit them if needed and open a PR.
   When the release was checked on another Plane version, the PR also updates the app's `## Compatibility` table.
   A release that raises the minor or major version also updates the app's README: the recommended `:X.Y`, the exact
   `:X.Y.Z` pin example and every `ghcr.io/alxwlw/<app>:` line.
2. On the PR, `ci` runs `bun packages/release/src/cli.ts check`, and the `release` workflow does a dry run: it
   builds and smoke-tests the images without pushing and shows the notes it would publish in each `publish`
   job's summary.
3. Merging releases: the images, the floating tags, the tag `<app>-v<version>` and the GitHub Release.

## A failed release

Actions → `release` → "Run workflow" on `main` (works from the phone): it plans again from the versions and
tags as they are. "Run workflow" on any branch other than `main` plans nothing: the `plan` job runs only for
pull requests and `main`. "Re-run failed jobs" is safe too: a released version is never tagged again and the floating
tags are recomputed when published.

## Notes are public

A changeset becomes the public Release notes. No names of people, teams, channels, hosts or work items from a
real installation.

## Locally

From the repository root:

```sh
bun packages/release/src/cli.ts check
bun packages/release/src/cli.ts plan
bun packages/release/src/cli.ts notes <app> <version>
bun packages/release/src/cli.ts floating <app> <version>
```
