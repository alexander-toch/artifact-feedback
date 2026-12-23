# Security

## Report privately

[Open a private vulnerability report](https://github.com/alexander-toch/artifact-feedback/security/advisories/new) on GitHub. Please don't open a public issue or pull request.

Include:

- the version or commit
- how you run it, for example behind which proxy, and whether `REVIEW_PASSWORD` is set
- the steps or a proof of concept
- what an attacker gains

Test on your own instance only, and leave real tokens and review links out of the report.

One person maintains this project and answers as soon as they can. Only the latest version gets fixes. Before the first release, that is the `main` branch.

## What counts

- A script in an artifact escapes the sandbox, for example to reach the review page or the password session.
- Someone reads or changes another artifact or its comments.
- Someone with a link does what needs the publish token, such as publishing or deleting.
- Someone gets around the review password or the publish token.
- Someone with one link makes the server unavailable.

If you're not sure, report it.

## Accepted by design

These are known, so they need no report unless they lead further than described.

- Anyone with a link, and the password if one is set, can read the artifact and its comments, add comments, reply, resolve and reopen.
- Reviewers' names are not verified.
- An artifact's own scripts can read that artifact's comments and send them elsewhere. They can also write comments there, as a reviewer can, and learn the name the reviewer has entered. They can pass on their own access too, which then works without the password for one to two days, or until the link is replaced.
- Artifacts may load content from other hosts, which then see each visit. A script loaded this way is one of the artifact's own scripts.
- Someone with links to several artifacts can slow down comment lists for a short time.
- Someone with a link can use up that artifact's 1000 comments, or lock its password form for 10 minutes with wrong passwords. Reviewers who are already in are not affected by the lock. The maintainer of a deployment can delete comments and replace the link.
