# Architecture

For contributors, and for anyone who wants to check the security claims in the [README](../README.md#security).

The whole server is one Node.js process with one SQLite file. The review page is HTML from the server with a small script. The comment tool is [SitePing](https://github.com/siteping/siteping), used as a library in the browser and on the server.

```mermaid
flowchart TB
  agent["Coding agent"]
  subgraph browser["Reviewer's browser"]
    page["Review page<br/>title, versions, name"]
    frame["Sandboxed frame<br/>artifact and comment widget"]
    page <-->|"MessagePort"| frame
  end
  subgraph server["Server"]
    api["/api<br/>agent API"]
    review["/a/SLUG<br/>review page"]
    content["/c/GRANT/<br/>files"]
    comments["/api/siteping<br/>reviewer API"]
    db[("SQLite<br/>files and comments")]
  end
  agent -->|"publish token"| api
  page -->|"link, password session"| review
  frame -->|"grant in the path"| content
  frame -->|"grant in a header"| comments
  api --> db
  review --> db
  content --> db
  comments --> db
```

## The parts

| Where                                      | What it does                                                               |
| ------------------------------------------ | -------------------------------------------------------------------------- |
| `docker-entrypoint.sh`                     | Checks and locks the data folder, runs the migrations, starts the server   |
| `src/server.ts`, `src/app.ts`              | Start, stop and the routes                                                 |
| `src/api.ts`                               | `/api`: what agents use. Everything needs the publish token.               |
| `src/review.ts`, `src/review-page.ts`      | `/a/SLUG`: the review page, the password form and the session              |
| `src/content.ts`                           | `/c/GRANT/PATH`: the files of an artifact                                  |
| `src/comments.ts`, `src/anchor.ts`         | `/api/siteping`: SitePing's handler, behind our own checks and limits      |
| `src/public.ts`                            | The browser scripts, the logo and `/skill.md`                              |
| `src/upload.ts`                            | Unpacks and checks uploads, packs downloads                                |
| `src/artifacts.ts`, `src/db.ts`            | Everything about storage                                                   |
| `src/tokens.ts`                            | Signs and checks grants and password sessions                              |
| `src/expiry.ts`                            | Deletes expired artifacts and leftovers                                    |
| `src/client/review.ts`                     | The script of the review page: name, version list, notice of a new version |
| `src/client/widget.ts` and what it imports | Runs inside the artifact and starts SitePing there                         |
| `skill/SKILL.md`                           | What an agent learns. The server puts its own address into it.             |

`npm run media` records the pictures in `docs/media` from the running app. It needs Docker, ffmpeg and Playwright's Chromium.

## A publish

1. `/api` compares the token in constant time.
2. The upload waits for its turn, because only one is read at a time. It is unpacked in memory. The limits apply while it is read, so a small archive can't unpack to more than allowed. Links, special files and paths that leave the folder are refused.
3. For a new version, `base` has to be the latest version. Otherwise the answer is 409, so nobody overwrites a version they haven't seen. `force=true` skips this check.
4. Each file is stored under its SHA-256 hash. Content that is already there, from any artifact, isn't stored again.
5. The version and its list of files are written in one transaction. Until then nobody sees any of it. If something fails, the content stored so far is removed.

The answer has the link, and warnings for paths such as `/assets/app.js`, which can't work below `/c/GRANT/`, and for a `Content-Security-Policy` meta tag, which can block the widget.

## A page view

1. `/a/SLUG` looks up the artifact. If a password is set and the browser has no valid session cookie, it answers with the password form.
2. The page contains a sandboxed iframe with the address `/c/GRANT/`. The grant is a signed token that names the artifact, a hash of its slug, one version, whether it may write, and when it ends.
3. `/c` checks the signature, the end and that the slug is still the current one. It sends the file with `Content-Security-Policy: sandbox …`. HTML gets one script tag at its end, everything else is sent as uploaded. The stored HTML never changes.
4. That script, the widget, reads the grant from the address of its page and sends it to the review page together with a `MessagePort`. The review page answers over the port with the name, language and color.
5. The widget starts SitePing, which loads the comments with the grant in a header.

Only the latest version gets a grant that may write. A page that was open before a publish keeps its own, so nobody loses a comment they are typing. It is stored with the version it was made on.

While a page is visible, it asks once a minute for a newer version, and the widget for changed comments. An unchanged list is answered with 304.

## A comment

1. When a reviewer enters the text field and no name is known yet, the widget asks for one over the port. The review page shows the dialog and keeps the name in its `localStorage`. The artifact can't read that, but its scripts can ask for the name the same way the widget does.
2. The comment goes to `/api/siteping`. Our code checks the grant, the limits and the free disk space, and then hands over to SitePing.
3. The server decides what a reviewer can't be trusted with: the version comes from the grant, replies are never marked as team, and SitePing's required email is a fixed placeholder.
4. SitePing stores several signals about the marked element, among them the `data-feedback-anchor` key around it. With these it finds the element again in the next version. SitePing takes the smallest element, or the keyed section, that contains the whole rectangle, so `snap.ts` first cuts off what a loosely drawn one has past the edge of its section. Every reader's browser runs the CSS selector and the XPath, and a crafted one could freeze it for minutes. So the server keeps only the forms SitePing itself writes.
5. A comment belongs to an artifact, a file and its hash route, not to a version. That is why it carries over. The route `#/` counts as none, because it shows the start page too. Shown on another version, its text starts with `[v1]`.
6. The agent reads the comments from `/api/artifacts/SLUG/feedback`, oldest first, 100 per page, and answers through `/api/feedback/ID`. When a reviewer replies to a closed comment, it opens again, so that the agent finds the reply.

A publish, a comment or a reply restarts an artifact's expiry. Views and status changes don't. The time is recorded before a comment is stored, and the expiry deletes an artifact only if that time is still the one it has seen. So a comment that comes in at the last moment keeps its artifact.

## Trust boundaries

| Who has                         | Can                                                                                                           | Can't                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| The publish token               | Everything                                                                                                    |                                                     |
| A link, and the password if set | Get grants for all versions of this artifact                                                                  | List, publish or delete anything, reply as the team |
| A grant                         | Read one version and all comments of its artifact. With write access, also comment, reply and change a status | The same, and find out the link                     |
| Nothing                         | Fetch `/skill.md`, the scripts, the logo and `/healthz`                                                       | Everything else                                     |

An artifact's scripts have its grant, because it is in their address. They could send it elsewhere, and whoever gets it needs no password. That is why a grant ends after one to two days, and at once when the link is replaced. It contains only a hash of the slug, so the permanent link can't leak this way.

`/api/siteping` accepts requests from the origin `null`, which every sandboxed page has. That is safe because no cookie counts there, only the grant. The password cookie is `HttpOnly` and `SameSite=Lax`, and only `/a` looks at it.

`e2e/isolation.spec.ts` runs an artifact that tries to break out. It also runs once without the sandbox, to prove that the attempts would work then.

## How content is stored

- An artifact has versions, and a version has a list of paths. Each path points to content by its hash. The slug is only an address, so replacing a link moves nothing.
- Content is split into chunks of 256 KB, each a row with base64 text. It counts as complete only after its last chunk. A crash can leave unused content, but never a version with half a file.
- Reading and writing go chunk by chunk, with a pause for other requests in between. SQLite calls block the process while they run.
- Deleting an artifact removes its versions, its comments and the content that no other artifact uses. Versions and comments are tied to it by foreign keys, so a comment that arrives during the deletion is refused and never left behind. SQLite overwrites deleted data (`secure_delete`), and the hourly clean-up empties the write-ahead log.
- An upload has to leave 100 MB free, and a comment 50 MB. On volumes under 500 MB it is a fifth and a tenth. A full SQLite database can't even delete.
- The data folder is the only one the container writes to, so its root can be read-only. The server keeps SQLite's temporary data in memory, and migrations put theirs into the data folder.

## Upgrades and going back

Migrations run before the server starts, and `/healthz` answers only after them. If one fails or is interrupted, the server stays off, also with the older image, and the message says how to continue. After an interrupted `feedback_artifact` there is nothing to undo by hand. Before an update, make a [backup](../README.md#backup) and stop the old instance. The new one doesn't start next to it.

An older image also starts on a newer database. It logs a warning with the migrations it doesn't know. That works only as long as migrations don't take away what the previous release uses, so write them that way: add columns with a default, as `blob_complete` does, and remove old ones a release later. A migration that rebuilds a table does it in one transaction, as `feedback_artifact` does, so a failure leaves the old table as it was.

On `SIGTERM` the server takes no new requests and gives running ones 10 seconds. Then it waits for a running clean-up step and closes the database. That is where the 15 seconds for stopping come from.

## What is logged

Everything goes to standard output and error. The first line names the version, the commit and the settings that matter, without secrets. After that:

- one line for each write by an agent, and for each of its requests that is refused or fails: method, path, status, duration and the reason, such as `POST /api/artifacts/Ab3xYz…/versions 409 12 ms: The latest version is 3`
- at most 10 lines a minute for requests without the publish token, so nobody can fill the disk with them
- errors with a stack trace and the request they belong to, and what the expiry has deleted

Of a slug or a grant only the first six characters appear, because the whole one opens the artifact. Titles, names and comments aren't logged, and neither are page views.

## Why it is like this

**An opaque origin instead of a second domain.** Artifacts run any script, on the same host as the review page. `sandbox` without `allow-same-origin` gives them an origin that equals no other, not even their own. This needs no second host name and no wildcard certificate. The price is that artifacts have no cookies, storage or service workers. The sandbox is set on the iframe and in the header, so it also holds when somebody opens `/c/…` directly.

**Grants instead of the session cookie.** A sandboxed page can't use cookies, but its files and comments need an access check. So the access is in the address. Relative paths keep it without any change to the artifact. A grant ends at midnight UTC, so the address stays the same for a day and the browser can cache files.

**A port instead of window messages.** Every sandboxed page has the origin `null`, also a foreign one that a link in the artifact has opened in the frame. An origin check can't tell them apart. The first message therefore has to contain the grant that the review page put into the frame's address. After that, everything goes over a `MessagePort`, which dies with the page that sent it. The next page in the frame can't listen.

**Base64 in chunks instead of binary columns.** Prisma turns binary values into an array with one number per byte. Reading 25 MB took about 350 ms of CPU, and downloads at the same time went over 500 MB of memory. Base64 text needs a sixth of the CPU and a third more disk.

**One upload at a time.** An upload of 25 MB can take about 150 MB of memory. The container is meant to run with 512 MB.

**Limits on lists and downloads.** A response that a client doesn't read stays in memory. 340 connections that started a 24 MB file and never read it reached the limit of the container. So there are at most 64 files on their way, and a response without progress for 30 seconds is cut off. Further files wait, the newest request first, because behind a flood the oldest would wait for all of it. Lists of comments are built whole and can be larger, so only 4 per artifact and 6 in total may be unfinished. More are answered with 429, and the widget tries again.

**One instance.** The queues, the locks around publishing and deleting, and the counters of the limits are in the memory of the process. A second one wouldn't know of them, and uploads would lose files. So `docker-entrypoint.sh` locks the data folder before the migrations, and a second instance on it stops with a message. The system frees the lock when the process ends, however it ends. Where a file system has no locks, the log has a warning instead.

**Leftover content is removed once per start.** Only a crash leaves content that no version uses, and after a crash comes a start. The clean-up runs 10 minutes later, together with the first check for expired artifacts. That leaves time to correct a wrong `EXPIRE_AFTER_DAYS` or a wrong clock before anything is deleted. The expiry then runs every hour.
