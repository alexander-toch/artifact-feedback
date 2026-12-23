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

## Development

`npm test` runs the unit tests, and `npm run e2e` builds the image and tests it in Chromium, Firefox and WebKit, which `npx playwright install` downloads once.
