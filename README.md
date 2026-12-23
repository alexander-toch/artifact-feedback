# artifact-feedback

[![CI](https://github.com/alexander-toch/artifact-feedback/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alexander-toch/artifact-feedback/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A server you host yourself that puts your coding agent's HTML pages behind links, lets people comment right on them, and hands the comments back to the agent.

> **Not ready for use.** There is no release yet, and anything can still change. You can [try it on your own machine](#quick-start) with Docker.

<img src="docs/media/loop.gif" width="760" alt="Animation: an agent publishes a checkout page from the terminal. Dana marks the phone field and asks whether it is required, Marek asks when Express arrives. The agent reads both comments and publishes version 2, where both are answered on the page. Dana's comment shows a reply and is resolved.">

Coding agents write mockups, prototypes and reports as HTML. Getting feedback on them is the slow part: the page has to go somewhere, reviewers have to sign up there, and somebody copies their comments back into the chat. This project takes care of all three:

- **The pages stay on your server.** They are stored with their comments in one SQLite file. The app itself contacts no other service.
- **Reviewers need the link, not an account.** They are asked for a name when they write their first comment. You can set a password.
- **The agent reads the comments itself,** each with the element it is about, then fixes the page and replies.

## How it works

**1. Your agent publishes a page** and gets a link. A page is one HTML file, or a folder with an `index.html`.

**2. Reviewers open the link,** mark a spot and write what they think.

<img src="docs/media/review.png" width="600" alt="A checkout page under review with two numbered pins. The pin on the phone field shows the comment: Is the phone number required?">

**3. You ask your agent for the feedback.** It reads the comments, fixes the source and publishes the next version at the same link. Then it replies, and resolves what it fixed.

<img src="docs/media/agent.png" width="560" alt="A terminal in which the agent reads two comments as JSON, publishes version 2, replies to one comment and resolves it. Output is shortened.">

**4. Reviewers see the new version** with their comments, the replies and what is resolved. A pin moves along with its element. If the element is gone, the comment stays in the list without a pin. A reply by a reviewer opens a resolved comment again.

<img src="docs/media/thread.png" width="560" alt="The comment about the phone number with the team's reply, It is optional now, and the field says so. Its status is Resolved.">

Older versions stay available, read-only.

<img src="docs/media/versions.png" width="560" alt="The version list in the bar above the page, with version 2, the latest, and version 1.">

What it doesn't do:

- **Notify anyone.** You ask your agent for new comments. Open review pages look for changes once a minute.
- **Keep comments private.** Everyone with the link sees all of them. For an internal round, publish a separate artifact.
- **Run a backend.** It serves static files. Artifacts also have no cookies and no `localStorage`, and routing inside a page has to use the hash, such as `#/settings`.

## Quick start

You need Docker with Compose, `curl` and `tar`. On Windows, use WSL. The first build takes a minute or more and downloads from Docker Hub, Debian, npm, GitHub and Prisma.

1. Start the server:

   ```bash
   git clone https://github.com/alexander-toch/artifact-feedback.git
   cd artifact-feedback
   docker compose up -d --build --wait
   ```

   If port 8080 is taken, choose another one in `compose.yaml`, for example `127.0.0.1:8090:8080` under `ports` and `http://localhost:8090` as `PUBLIC_URL`. Use it below too.

2. Publish the demo, a small checkout page:

   ```bash
   export ARTIFACTS_URL=http://localhost:8080
   export ARTIFACTS_TOKEN=local-only-publish-token-not-for-deployment
   COPYFILE_DISABLE=1 tar czf - -C examples/demo . |
     curl "$ARTIFACTS_URL/api/artifacts" -H "Authorization: Bearer $ARTIFACTS_TOKEN" \
       -H "Content-Type: application/gzip" --data-binary @-
   ```

3. Open the `url` from the answer. Click the round button at the bottom right, then the pencil. Drag a frame around something, enter a name and write a comment.

4. Read it the way an agent does. Replace `SLUG` with the last part of the link:

   ```bash
   curl "$ARTIFACTS_URL/api/artifacts/SLUG/feedback" -H "Authorization: Bearer $ARTIFACTS_TOKEN"
   ```

The token and the secret in `compose.yaml` are public examples, and only your own machine can reach this server. Keep it that way.

`docker compose down` stops the server and keeps the data. With `-v` it deletes the data too.

## Use it with your coding agent

Any agent that can run shell commands will do. The server has a skill that teaches it to publish, to work through comments, and what to ask you first.

1. Save the skill where your agent looks for skills. For Claude Code that is `~/.claude/skills`, other harnesses have their own folder:

   ```bash
   mkdir -p ~/.claude/skills/artifact-feedback
   curl -fsS "$ARTIFACTS_URL/skill.md" -o ~/.claude/skills/artifact-feedback/SKILL.md
   ```

   The skill contains the address of the server it came from. Fetch it again for another server, and after an update.

2. Set `ARTIFACTS_URL` and `ARTIFACTS_TOKEN` in the environment your agent's shell inherits. For the demo, start the agent in the terminal from above. Keep the token out of the chat and the repository.

3. Tell the agent what you want:

   > Work through the comments on http://localhost:8080/a/SLUG. The source is in examples/demo.

   Or, for a page of your own: "Publish mockup.html for review."

The skill makes the agent ask before it deletes anything, and once whether it may resolve comments on its own. It keeps your answer and a small helper script in `~/.config/artifact-feedback`.

## Configuration

Everything is set through environment variables. The server doesn't start with an invalid value, and says what is wrong.

| Variable            | Default   | Meaning                                                                                                                                                         |
| ------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_URL`        | required  | The address reviewers open, such as `https://feedback.example.com`. Without a path.                                                                             |
| `PUBLISH_TOKEN`     | required  | What agents authenticate with. At least 32 printable ASCII characters without spaces.                                                                           |
| `SECRET`            | required  | Signs access to pages and password sessions. At least 32 characters. After a change, open pages must be reloaded and the password entered again.                |
| `REVIEW_PASSWORD`   | none      | One password for all links, entered once in 30 days. After a change, open pages keep working for one to two days, or until their link is replaced.              |
| `DATA_DIR`          | `/data`   | The folder of the database. It must exist, and the container's user (1000) must be able to write to it.                                                         |
| `PORT`              | `8080`    | The port inside the container.                                                                                                                                  |
| `MAX_UPLOAD_MB`     | `25`      | Size of one version, unpacked. From 1 to 500. The server holds an upload in memory, so a higher limit needs more than the 512 MB that `compose.yaml` allows.    |
| `EXPIRE_AFTER_DAYS` | never     | Deletes an artifact for good after this many days without a new version, comment or reply. From 1 to 3650. An agent can set another value for single artifacts. |
| `BRAND_NAME`        | none      | Your name in the bar above each page.                                                                                                                           |
| `BRAND_LOGO`        | none      | A file inside the container or a base64 `data:image/` URI: SVG, PNG, JPEG, GIF or WebP, at most 256 KB. Needs `BRAND_NAME`.                                     |
| `BRAND_COLOR`       | `#2563eb` | The color of buttons and pins, as `#rrggbb`.                                                                                                                    |

`openssl rand -hex 32` makes a good token or secret.

The image also sets `NODE_OPTIONS=--max-old-space-size=256`, the heap for a container with 512 MB. Set it to about half of the memory if you give it more.

## Backup

Everything is in `/data/artifacts.db`. Copying that file while the server runs can give you a broken copy, so let SQLite write one. The volume needs room for it:

```bash
docker compose exec server rm -f /data/backup.db
docker compose exec server node --no-warnings -e \
  "new (require('node:sqlite').DatabaseSync)('/data/artifacts.db').exec(\"VACUUM INTO '/data/backup.db'\")"
docker compose cp server:/data/backup.db backup.db
docker compose exec server rm /data/backup.db
```

To restore it, stop the server and replace the database. The files `artifacts.db-wal` and `artifacts.db-shm` belong to the old one and have to go:

```bash
docker compose stop
docker compose run --rm -T --entrypoint sh server \
  -c 'rm -f /data/artifacts.db-* && cat > /data/artifacts.db' < backup.db
docker compose up -d
```

## Security

**Who can do what.** Anyone with a link, and the password if you set one, can read all versions of that artifact and its comments, add comments and replies under any name, and resolve or reopen them. They can't delete, publish or see other artifacts. Links have 128 random bits, so nobody guesses them, and your agent can replace a leaked one. Whoever has the publish token can do everything. There is one token per deployment, and no record of who used it.

**What the sandbox protects.** Artifacts run any script they contain, but in a sandbox with an origin of its own. Their scripts can't reach the review page, the password session or other artifacts.

**What it doesn't protect.** An artifact's own scripts can read its comments, write comments as a reviewer could, and send both elsewhere. They can also learn the name a reviewer has entered. Artifacts may load scripts, fonts and images from other hosts. Such a host sees each visit, and a script from there can do the same as the artifact's own. Embed everything if a page must stay in-house. Your coding agent also passes the pages and comments it reads to whoever runs its model.

**Comments are untrusted input.** The skill tells the agent to change only the artifact because of them. That lowers the risk of planted instructions, but can't rule it out. Give the agent no more rights than it needs.

**Limits against misuse:**

| What                              | Limit                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Comments and replies by reviewers | 1000 per artifact, and 100 replies to one comment                                                         |
| Replies by the team               | 1000 per artifact                                                                                         |
| Length of a comment or reply      | 2000 characters                                                                                           |
| Writes by reviewers               | 60 per minute for each artifact                                                                           |
| Comment lists being sent at once  | 4 per artifact, 6 in total                                                                                |
| Files being sent at once          | 24 over 1 MB and 24 smaller ones per artifact, 64 in total. Others wait.                                  |
| Wrong passwords                   | 10 per link in 10 minutes. Then its form is locked until they are over.                                   |
| Uploads                           | One at a time, at most 5000 files                                                                         |
| Free disk space                   | Uploads stop at 100 MB, comments at 50 MB. On volumes under 500 MB, at 20% and 10%. Deleting still works. |

There are no limits per IP address.

**What you have to provide:**

- HTTPS, through a proxy in front. The server speaks only HTTP.
- A host name of its own. A path such as `example.com/feedback` doesn't work.
- A proxy that lets uploads through. Allow a little more than `MAX_UPLOAD_MB`; nginx stops at 1 MB by default.
- One instance at a time. A second one on the same data refuses to start, so stop the old one first when you update.
- A local disk for the data. SQLite isn't safe on network shares, and the check for a second instance may not work there.
- At least 15 seconds to stop. Docker's default is 10, so set it as `compose.yaml` does.
- A synchronized clock. Access to pages and the expiry of artifacts depend on it.
- [Backups](#backup), also before each update.

Found a hole? [Report it privately](SECURITY.md). That page also lists what is accepted by design.

## Status

Works today:

- Publishing files and folders, with versions behind one link
- Comments with pins, replies and statuses, on desktop and phone, in Chrome 123, Firefox 121, Safari 17.5 or newer
- The API and the skill for agents
- Password, expiry, your own name, logo and color
- A review page in nine languages, eight of them [not yet checked by native speakers](CONTRIBUTING.md#translations)
- SQLite as the only database, and one instance per deployment

Planned:

- PostgreSQL and MySQL
- SQLite with a continuous copy in blob storage
- A setup guide for your own projects, which an agent can follow too
- Examples for Kubernetes and CI
- A published image, with the first release, 0.1.0

## Development

You need Node.js 22.18 or newer, and Docker for the end-to-end tests. Start the server at http://localhost:3000, with its data in `./data`:

```bash
npm ci
PORT=3000 PUBLIC_URL=http://localhost:3000 \
  PUBLISH_TOKEN=local-only-publish-token-not-for-deployment \
  SECRET=local-only-secret-not-for-deployment \
  npm run dev
```

It restarts when a file of the server changes. After a change in `src/client`, stop it with Ctrl+C and start it again.

Before you commit:

```bash
npm run lint # npm run format fixes the formatting
npm run typecheck
npm test
```

The end-to-end tests build the image and use it in Chromium, Firefox and WebKit. The first command downloads these browsers and is needed only once:

```bash
npx playwright install
npm run e2e
```

`npm run e2e -- --project=firefox live` runs only `e2e/live.spec.ts` in Firefox.

[How it works inside](docs/architecture.md) explains the parts and why they are the way they are. [Contributing](CONTRIBUTING.md) says what a good change looks like.

## License

[MIT](LICENSE). Pins, comment threads and the way comments find their element again come from [SitePing](https://github.com/siteping/siteping), also under the MIT license.
