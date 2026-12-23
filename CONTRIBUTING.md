# Contributing

Bug reports, fixes and translation checks are welcome. Report security problems [privately](SECURITY.md), not in an issue. Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

Issues and pull requests are public. Leave out tokens, passwords, review links and other people's data.

## Set up and test

See [Development](README.md#development) in the README. CI runs the same checks, with the end-to-end tests in all three browsers. On your pull request it starts once the maintainer has approved the run.

## A good change

- One thing per pull request, and small. For something larger, open an issue first.
- A test that fails without your change.
- No new dependency without a reason that you give in the pull request.
- Comments in code only for a why that isn't obvious.
- Made-up data in examples and tests.

GitHub Actions workflows may only use actions by GitHub and `docker/*`, pinned by full commit hash.

## Rules that protect users

- **Never `allow-same-origin`**, neither in the `Content-Security-Policy` header nor on the iframe. Artifacts run any script they like, and the sandbox keeps it away from the review page and from other artifacts.
- **The app calls nobody.** No telemetry, no update checks, no fonts or scripts from a CDN.
- **Comments are untrusted input.** Anyone with a link can write them. Limit them, escape them wherever they are shown, and never put them into a command. This also holds for what [the skill](skill/SKILL.md) tells agents to do. `test/skill.test.ts` runs its commands.

## Upgrading pinned dependencies

Dependabot gives each of these entries its own pull request, outside the update of everything else. A daily job merges Dependabot pull requests that pass all checks, so a test is what stops a bad upgrade.

- **`@siteping/*`:** before 1.0, and the widget code relies on its class names and internals. `npm test` runs SitePing's test suite for its store, and `e2e/siteping.spec.ts` finds renamed elements. `src/anchor.ts` accepts only the selectors and paths that its generators write, so compare it with them. Run the other end-to-end tests too.
- **`prisma` and `@prisma/*`:** SitePing tests its database adapter with Prisma 6, so no Prisma 7 or newer for now. All three need the same version. Run `npm test`, which includes the migrations, and the end-to-end tests.
- **`tar-stream`:** `src/upload.ts` patches its internals to limit PAX headers. Read what changed in it, then run `test/upload.test.ts`.
- **`oxlint`, `oxlint-tsgolint` and `oxfmt`:** a new version can report or format differently, so run `npm run lint`. `oxlint-tsgolint` checks types with its own copy of TypeScript, so keep its major version the same as that of `typescript`.
- **`@hono/node-server`:** the memory limits for slow or vanished clients depend on how it handles requests and responses. Run `npm test`, which uses real connections, and the end-to-end tests.

`overrides` in `package.json` forces fixed versions of two vulnerable packages of Prisma's command line tool. Remove an entry once Prisma itself asks for a fixed version.

## Licenses

The image ships the licenses of the code in it. `scripts/licenses.mjs` checks them while the image is built (`docker compose build`) and stops if one is missing. A dependency that bundles other packages may need entries in `scripts/bundled-licenses.txt`.

## Translations

The texts of the review page in these languages have not been checked by a native speaker:

- French
- German
- Spanish
- Italian
- Portuguese
- Russian
- Japanese
- Korean

If you speak one of them, please read it in [`src/i18n.ts`](src/i18n.ts). Send a pull request with corrections, or open an issue to say that it reads well. Then it can come off this list.
