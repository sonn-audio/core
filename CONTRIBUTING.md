# Contributing

Thanks for contributing to sonn core! Below are short guidelines to keep contributions consistent with our branch flow, Docker builds and commit linting.

## Commit messages
We use Conventional Commits (enforced by commitlint on every PR). Some examples:

- `feat: add blablabla`
- `fix(parser): prevent crash on missing metadata`
- `chore: update dependencies`
- `docs: update README`
- `refactor!: change API contract` (the `!` marks a breaking change)

## Branch strategy
- `dev`: integration branch. All PRs target `dev`. Every push to `dev` builds and publishes the `ghcr.io/.../core:dev` and `:dev-latest` Docker images.
- `beta`: prerelease channel. Promoted from `dev` when a prerelease is cut.
- `main`: stable channel. Promoted from `beta` (or `dev`) when a stable release is cut.

## Pull Request flow
1. Create a feature branch from `dev`.
2. Open a PR targeting `dev` and ask for reviews.
3. Ensure all CI checks are green (lint, tests, commitlint).
4. Once merged into `dev`, the change is available via the `:dev` Docker tag.

## Releases
Releases are cut manually from a GitHub Release. A prerelease publishes Docker tags `:<version>`, `:beta` and `:beta-latest`; a stable release publishes `:<version>` and `:latest`.

## Protocol maps
What sonn core says to other systems, and what they were seen to do. Read the one for the part you change, and keep it in step.

- [Loxone app](docs/loxone-client-map.md): connection, authentication, every command and event, and what the app requires of a server. The tests next to it enforce it.
- [Loxone Miniserver](docs/loxone-miniserver-map.md): how it finds, pairs with and configures an Audioserver, and every command it sends.
- [BluOS](docs/bluos.md): what is sent to a player, when, and what the player does.
- [Spotify Soloist](docs/soloist-interface-map.md): command line, files, log lines, exit codes and the WebSocket control channel.
