# artifact-feedback

A self-hosted container that serves HTML artifacts as links and collects review comments that coding agents can read through an API.

**Not ready for use.** This project is being built in the open. The first release will be 0.1.0.

## Try it locally

You need Docker. The secrets in `compose.yaml` are public examples, so keep this instance on your own machine.

1. Start it:

   ```bash
   docker compose up -d --build --wait
   ```

2. Publish the demo, a small checkout page:

   ```bash
   export TOKEN=local-only-publish-token-not-for-deployment
   COPYFILE_DISABLE=1 tar czf - -C examples/demo . | curl http://localhost:8080/api/artifacts \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/gzip" --data-binary @-
   ```

3. Open the `url` from the answer and use the button at the bottom right to comment on the page.

4. Read the comments the way an agent does. `SLUG` is the last part of the link:

   ```bash
   curl http://localhost:8080/api/artifacts/SLUG/feedback -H "Authorization: Bearer $TOKEN"
   ```

5. Publish the corrected page as version 2, and reload the link:

   ```bash
   COPYFILE_DISABLE=1 tar czf - -C examples/demo assets -C ../demo-v2 index.html | curl "http://localhost:8080/api/artifacts/SLUG/versions?base=1" \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/gzip" --data-binary @-
   ```

http://localhost:8080/skill.md is the skill that teaches a coding agent all of this.

`docker compose down` stops the server and keeps the data. With `-v` it deletes the data too.

When the disk is almost full, new versions and then new comments are refused with status 507 and a message that says so. Deleting always works.

## Development

You need Node.js 22.18 or newer. The end-to-end tests also need Docker.

1. Install the dependencies:

   ```bash
   npm ci
   ```

2. Start the server at http://localhost:3000. It keeps its data in `./data`:

   ```bash
   PORT=3000 PUBLIC_URL=http://localhost:3000 \
     PUBLISH_TOKEN=local-only-publish-token-not-for-deployment \
     SECRET=local-only-secret-not-for-deployment \
     npm run dev
   ```

   It restarts when a file of the server changes. After a change in `src/client`, stop it with Ctrl+C and start it again.

3. Publish the demo as above, with port 3000 instead of 8080.

Before you commit:

```bash
npm run lint
npm run typecheck
npm test
```

`npm run lint` checks with [Oxlint](https://oxc.rs/docs/guide/usage/linter), which also reads the types, and [Oxfmt](https://oxc.rs/docs/guide/usage/formatter). `npm run format` formats the files.

The end-to-end tests build the image and use it in Chromium, Firefox and WebKit. The first command downloads these browsers and is needed only once:

```bash
npx playwright install
npm run e2e
```

`npm run e2e -- --project=firefox live` runs only `e2e/live.spec.ts` in Firefox.
