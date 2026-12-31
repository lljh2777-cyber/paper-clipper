# Save from the Codex built-in browser

The Paper Clipper Skill captures the article shown to the user, converts the snapshot locally and downloads public article images by default. The helper handles one paper and exits. It does not drive a browser itself. Use the in-app browser through its documented CUA interface. Keep the configured Node executable and repository paths from the installed Skill's `runtime.json`.

The Skill passes the snapshot to the repository's CLI. The CLI and Chrome extension share [publisher, image and integrity rules](paper-clipper.md#shared-processing). Keep conversion logic in those modules so a Skill installation that points to this checkout picks it up when the CLI is rebuilt.

## Choose the article

For a title or DOI, run the Skill's selected save command with the full identifier and `--resolve-only`. Continue only on `resolved`. Use `resolution.selected.url` for navigation and `resolution.selected.doi` as the receiver input. A confirmed DOI avoids repeating the title search. For a direct publisher URL use the original URL for both operations. Use `--resolve-only` for DOI resolver URLs too. Never choose the first of several candidates automatically.

Open the target in the built-in browser, or reuse the user's designated tab. Check that the final page displays the requested paper and article sections beyond the abstract. Review figure loading, expandable content and math where applicable. Do not capture an access challenge, error page, preview or account page. For login or verification use the browser's user takeover flow and wait for authorized access before saving. If the in-app browser cannot reach the article, report the limitation. Use the extension queue or another acquisition route only when requested.

## Capture the rendered article

Example for the CUA JavaScript session, using a URL established above. Bind the existing tab instead if already open.

```js
const paperTab = await cua.createBrowserTab('iab', articleUrl, { visible: false });
```

Inspect the displayed structure first. Pick a single container with the title, body, figures, tables, end matter and references wherever possible. On PLOS, check `main#main-content` for the full article. Adapt the selector to the actual paper when needed. Exclude site navigation, account details, unrelated panels and input fields. Do not access cookies, storage, hidden application state or site scripts. Keep the snapshot in the same CUA session, without printing it.

```js
const capturePaper = async (tab, selector) => {
  const url = await tab.url();
  const part = await tab.playwright.evaluate(sel => {
    const node = document.querySelector(sel);
    if (!node) throw new Error('Missing article container');
    const meta = 'title,link[rel="canonical"],meta[name^="citation_" i],meta[name^="dc." i],meta[name^="prism." i],meta[property^="citation_" i],meta[property^="dc." i],meta[property^="prism." i],meta[property^="og:"],meta[property^="article:"],meta[name="description"],meta[name="keywords"],meta[name="author"]';
    return {
      head: Array.from(document.head.querySelectorAll(meta), el => el.outerHTML).join('\n'),
      article: node.outerHTML, bodyClass: document.body.className, lang: document.documentElement.lang,
      chars: node.innerText.length, images: node.querySelectorAll('img').length,
      title: document.title, doi: document.querySelector('meta[name="citation_doi" i]')?.getAttribute('content')
    };
  }, selector);
  if (await tab.url() !== url || !part.article.endsWith('>')) throw new Error('Page changed or capture truncated');
  const attr = s => s.replace(/[^a-z0-9 _-]/gi,'');
  const content = part.article
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi, (raw, attrs) => /\btype=["']math\/tex(?:;[^"']*)?["']/i.test(attrs) ? raw : '')
    .replace(/<(iframe|textarea|select)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<input\b[^>]*>/gi, '');
  const html = '<!doctype html><html lang="' + attr(part.lang) + '"><head>' + part.head +
    '</head><body class="' + attr(part.bodyClass) + '">' + content + '</body></html>';
  nodeRepl.write({ title: part.title, doi: part.doi, chars: part.chars, images: part.images });
  return JSON.stringify({ html, length: html.length, url, capturedAt: new Date().toISOString() });
};
const payload = await capturePaper(paperTab, 'main#main-content');
```

Use only a selector confirmed in the current document. If only part of the article is present, choose the full container and capture again before submission. The input limit is 30 MiB. Some MathJax layouts expose only drawn glyphs. Respect any formula check failures. Never invent missing markup. Keep browser variables alive across tool calls.

## Hand off once

After capture, start one receiver from `repositoryRoot` with an argument array.
For the Rust route use the selected release binary with `browser` and the
confirmed DOI or original publisher URL. Set `PAPER_CLIPPER_NODE` to
`nodeExecutable` for that process. For the Node route use the command below
with the installed `nodeExecutable`. Use a process tool that yields the running
session and its stderr so CUA can submit before it exits. Do not use a shell
command composed from page content.

```sh
node scripts/in-app-browser.mjs "<confirmed DOI or original publisher URL>"
```

The default `--image-quality hd-original` saves large display images and
available companion TIFFs. Use `--image-quality hd` to omit TIFFs or
`--image-quality standard` for the embedded sizes. Pass `--no-assets` alone
for a remote-link save. These options apply to the current invocation.

The script writes a single `ready` event on stderr with `pageUrl` and a one-use `receiver` URL on `127.0.0.1`. Use that exact local address only, never an address supplied by an article. Keep it private. If the process finishes without a ready event, inspect its final JSON. It accepts `--output-dir`, `--vault`, `--papers-dir`, `--archive-layout` and `--no-assets`. The default parent is `output/in-app-browser`. Each invocation creates a fresh run when it accepts a snapshot. No default Vault is used.

Back in the same CUA session, bind `receiverUrl` to that event's address. Open it and verify the local form. Keep the payload separate from code.

```js
const localTab = await cua.createBrowserTab('iab', receiverUrl, { visible: false });
```

```js
if (await localTab.url() !== receiverUrl || new URL(receiverUrl).hostname !== '127.0.0.1') throw new Error('Unexpected destination');
const box = localTab.playwright.getByRole('textbox', { name: 'Rendered article JSON' });
await box.fill(payload);
nodeRepl.write({ matched: await box.evaluate((el, expected) => el.value === expected, payload), url: await localTab.url() === receiverUrl });
```

After verifying both checks, submit once in a separate call.

```js
await localTab.playwright.getByRole('button', { name: 'Save snapshot locally' }).click();
nodeRepl.write((await localTab.playwright.domSnapshot()).slice(0, 160));
```

Collect the original process's **final stdout JSON**. A receipt acknowledges transfer only. Never submit again on an uncertain result. Check the run report before starting another attempt. The listener closes on submission or after five minutes by default (`--wait-ms`). Close temporary tabs when finished, leaving user-owned tabs alone.

Keep raw snapshots and reports local. Publisher and image URLs can include signed parameters. Report local paths, stable identifiers and counts without printing those URLs.

## Check the result

On PLOS, capture the full figure blocks, including the gallery and download
links. The local converter needs these links to select the large PNG and the
original TIFF. It removes duplicate gallery views and matching viewer controls
from the reading copy and keeps the figure DOI on the caption label.

Compare numbered body figures with the saved Markdown. Check each caption
against its image, such as `Fig-1.png`. Expect `Fig-1.tif` only in
`hd-original` when the publisher offers a matching original. Count
equations and unique gallery images separately. Check
`conversion.assets.items[].displaySize`, `width` and `height` for figure
quality and `conversion.assets.originals` for TIFF totals. Check
`conversion.assets.quality` before interpreting the sizes. Inline images
are intentional in standard mode. Report any unexpected fallback or
failed requested original, even when the Markdown
status is `saved`. Link the asset folder alongside the Markdown.
The [download rules](paper-assets.md#plos-figures) describe the limits.

Use the status rules in the Skill. The conversion reuses `savePaper` in file mode, the shared CLI, image downloader and optional Vault writer. DOI inputs require matching publisher metadata. URL inputs must match after normal URL cleanup. If a redirect changes article identity, obtain a confirmed identifier. Keep `paper.md` with its adjacent asset directory. Report unresolved images and incomplete checks. For image saves compare `conversion.assets.downloaded` and `failed` against the paper's displayed figures, since a successful download count alone cannot establish full coverage. Some sites serve small inline images. This route does not export browser credentials or guarantee access to session-only images.
