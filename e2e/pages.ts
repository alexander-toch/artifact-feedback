export const html = (title: string, body: string, head = "") => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body { margin: 0; font: 16px/1.5 system-ui, sans-serif }
main { max-width: 640px; margin: 0 auto; padding: 24px 20px 160px }
section { margin: 24px 0; padding: 20px; border: 1px solid #bbb }
</style>
${head}
</head>
<body>
<main>${body}</main>
</body>
</html>`;

// A region with this name for the tests, and the key that keeps a comment on it in later versions.
export const section = (name: string, text = "Some text to comment on.") =>
  `<section aria-label="${name}" data-feedback-anchor="${name.toLowerCase()}"><h2>${name}</h2><p>${text}</p></section>`;

const links = `<nav><a href="index.html">Plans</a> <a href="dates.html">Dates</a></nav>`;
const start = section("Start", "Free for two people.");
const steps = section("Steps", "Create a workspace, then invite your team.");

// Version 2 puts the plan Team in another place and changes its price.
export const site = (version: 1 | 2) => ({
  "index.html": html(
    "Plans",
    version === 1
      ? links + start + section("Team", "€18 per month.") + steps
      : links + section("News", "Team costs less now.") + start + steps + section("Team", "€14 per month."),
  ),
  "dates.html": html("Dates", links + section("Schedule", "Six weeks, starting in January.")),
});
