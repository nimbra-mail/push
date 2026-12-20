# Contributing to Nimbra push

Nimbra push wakes the iOS app when new mail arrives. It is small on purpose, and its privacy promise is the point
of it: it never sees mail and never keeps a sign-in. Bug fixes are welcome; for anything bigger, open a discussion
first and wait for a yes.

## Getting it running

You need Node.js 24 and pnpm.

```sh
pnpm install
pnpm typecheck
pnpm test        # offline: in-memory store, fake APNs, local keys, stubbed fetch
```

## What a good change looks like

- **Nothing more is kept.** No mail, no OAuth token, no address in the clear. A new field in Redis needs a reason
  and a TTL.
- **Nothing sensitive is logged.** Log only through `src/log.ts`, with its fixed fields.
- **The contract holds.** The app's client in [core](https://github.com/nimbra-mail/core) depends on the API in the
  README: change both together, and add a version when a change would break an older app.
- **Tested.** Every route change comes with a Vitest test, and `pnpm typecheck && pnpm test` passes.
- **No new dependencies** without asking first.

## Commits and pull requests

Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/)
(`feat: …`, `fix: …`), with a lowercase description and no trailing period. Every change adds a line under
`## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).

## Licensing of contributions

By submitting a contribution, you agree that it is licensed under the same terms as the project: the GNU Affero General Public License v3.0 or later. You keep your copyright. There is no contributor license agreement to sign.

Questions or ideas? Talk to us on [Discord](https://nimbra.me/discord).
