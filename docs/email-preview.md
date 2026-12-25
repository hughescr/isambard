# Email previews (#158)

Izzy can put an **Open full preview** button on two kinds of #admin card:

- **Outbound approval cards** (a draft Izzy wants to send). The page shows the draft exactly as WildDuck stores it: every header (From, To, Cc, Bcc, Reply-To, Subject, Date, Message-ID), the full plain-text body, the HTML body in a sandboxed frame, and every attachment as a download.
- **Inbound Review and Unsafe cards** (mail the classifier marked uncertain or unsafe, now sitting in the Review or Quarantine mailbox). The page shows **what Izzy would read if you let the mail through, and nothing else**, with heuristic highlights on anything that looks off. See [The inbound preview](#the-inbound-preview).

Both pages are served by one small HTTP server inside Izzy's process. It listens on `127.0.0.1` only, so nothing outside the Mac can reach it directly. At startup Izzy publishes it to your own tailnet with `tailscale serve`, at `https://<mac-name>.<tailnet>.ts.net/izzy-preview-<port>` (with the default port, `/izzy-preview-8787`). Only devices on your tailnet can open that address, and by default only your own Tailscale login is let in.

The preview is **on by default**. If anything stops it from working, Izzy logs one line saying why, cards simply have no button, and everything else carries on. The "safe, but not on the allowlist" notice and the allowlisted-sender auth-failure notice never have a preview button.

## Setup

1. **Install Tailscale** on the Mac Izzy runs on and on your phone (and any other device you approve from). Sign them all in to the same tailnet.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), open **DNS** and turn on **MagicDNS** and **HTTPS Certificates**.
3. Restart Izzy.

That's all. Check it by asking Izzy to draft an email to someone not on the allowlist. The approval card should have an **Open full preview** button that opens on your phone. The button appears a few seconds after startup, once the Tailscale setup below has finished; cards posted before then have none.

## The inbound preview

A Review or Unsafe card has the same four buttons as ever (Trash, Junk, Allow, Allow + Allowlist) and, when the preview is published, a fifth: **Open full preview**. Allow + Allowlist is missing when the sender's address is too long for the card to show whole. The preview button opens `https://<mac-name>.<tailnet>.ts.net/izzy-preview-<port>/i/<review|quarantine>/<uid>/<token>`.

### What the page shows

Only what Izzy would get from `getEmailContent`, produced by the same code that serves Izzy, so what you read is what Izzy reads:

1. **Findings**: a count, then each finding with what it is, why it matters, where it is, the text it matched, and a link that jumps to it in the text. Findings that are guesses are labelled "(heuristic)". A finding with no place in the text (one about the subject, the sender name or an attachment, or one with no range) has no link. The panel lists every finding about the subject, the sender name or an attachment (up to 100), then the body findings (up to 200), so a noisy body cannot push the others out. A line such as "340 more not listed: 338 run of invisible characters, 2 injection phrase" counts what was left out, per kind. As on the card, the two position notices are neither listed nor counted; the markers in the text show them.
2. **Headers**: the header lines Izzy gets: From, To, Cc (only when there is one), Subject and Date.
3. **What Izzy reads**: the whole converted body, uncut. Two markers sit in it:
   - where **Izzy's default view ends** (the body is cut at 50,000 bytes by default; Izzy reads the text after the marker only if it opens the full-body file, and the classifier never saw it). It appears only when the body was cut.
   - where the **Discord card excerpt ends** (the first 500 characters, and never more than 1,000 UTF-16 units: a long run of combining marks or joined emoji counts as few characters but many units). It appears only when the body is longer than the excerpt.

   Invisible characters inside an invisible, bidi, control or tag character finding are drawn as visible chips such as `U+200B`; elsewhere (inside an emoji, say) they are left alone. Links appear as Izzy gets them, as `label [url]`, and are plain text, never clickable. Highlights are yellow, guesses (heuristic findings) orange, and an unchecked part grey. Only the first 2,000 highlights (by position in the text) are drawn; when there are more, a notice above the text says so, and chips are still drawn for every such finding. When nothing follows the body in what Izzy gets (the body was not cut and there are no attachments), trailing whitespace and other characters that `trim` removes (including U+FEFF) never reach Izzy, so the page does not show them either.
4. **Attachments**: name, type and size as the sender declared them, each as a download, and in a last column the warnings (the reason of every finding about that attachment, or "—"; two attachments with the same name each get their own). Izzy gets these files; the classifier never saw them.

### What it deliberately does not show

- the rendered HTML,
- the plain-text part when the message also has HTML (Izzy reads the HTML converted to text and ignores the plain-text part then),
- the raw message source,
- Reply-To, Message-ID, received time, mailbox, SPF/DKIM results.

The page shows what Izzy sees and nothing else, because the point is to judge what Izzy would act on. And no email HTML is ever served, so opening the page cannot signal the sender: it has no script, frame, image or remote resource, and no link from the email is clickable, so nothing is fetched from the sender's servers.

Because the page is Izzy's text, markup that the conversion drops (an element with the `hidden` attribute or an inline `display:none` style) is not there to see, and text hidden any other way (a stylesheet, zero size, white on white) is shown as ordinary text and not marked: the page does not look at HTML styling at all.

### The highlights

Findings only inform. **They never block, move or change any mail.** They look at Izzy's text, the Subject, the sender's display name and the attachment names. All of them are pattern checks with no model involved, and many are heuristics that give false alarms and misses. What each one catches, and what it does not:

| Highlight | What it flags | What it does not catch |
|---|---|---|
| Invisible, bidi, control and tag characters | Zero-width and other invisible characters, bidirectional-text controls, control and format characters, and tag characters (U+E0000 to U+E007F, which spell out hidden text a model can read). U+2800 (the Braille blank) is flagged too, as it looks blank. A run of adjacent ones of one kind is one finding. | Characters in their ordinary place are exempt: an emoji joiner between two emoji, and a presentation selector straight after an emoji; a joiner or non-joiner after a letter or combining mark and before a letter in Arabic or in an Indic script (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Sinhala); a left-to-right, right-to-left or Arabic letter mark touching an Arabic or Hebrew letter; and a well-formed emoji flag tag sequence (the black flag, two to seven tag letters or digits, the cancel tag), which is taken whole. A second selector in a row, a selector after something that is not an emoji, a joiner anywhere else, and the embedding, override and isolate controls are still reported. Newline, tab and carriage return are ordinary. |
| Mixed-script words (heuristic) | A word that mixes Latin letters with Cyrillic, Greek or Armenian ones, the way look-alike letters fake a name. | Other scripts, whole words written entirely in look-alike letters, and any full table of Unicode confusables. |
| Suspicious link (heuristic) | A link whose label names a different host than the link goes to (hosts compared exactly, ignoring case, a leading `www.` and a trailing dot), and a link with a user name or password in front of the host, a raw IP address, or a punycode host. A link over 2,048 UTF-16 units is not parsed: it is reported as too long to check, with its first 255 units as the evidence. | Hosts are compared exactly, with no public-suffix logic, so `mail.example.com` against `example.com` counts as a mismatch. Only the words just before the bracket on the same line are read as the label, and a label word that looks like a file name (`report.pdf`) is not taken for a host. |
| Injection-like wording (heuristic) | English wording aimed at an AI: instructions addressed to an AI, agent or Izzy by name, "ignore previous instructions" forms, chat-role lines and chat-template tokens, fake "end of email" or delimiter markers (including a forged `[body truncated:` line and runs of backticks), and requests to call a tool, send data, read files, name a key file or visit a URL. It reads the body, the Subject, the sender's display name and every attachment name, since Izzy gets all of them as text. Case, full-width letters, odd whitespace and zero-width characters inside a word do not hide a phrase. It reads at most the first 200,000 UTF-16 units of each of those; see the limits below. | Other languages, paraphrases, and anything not in the pattern list. |
| Suspicious attachment | An executable or script type (including `.html` and `.svg`), a macro-enabled Office file, an archive, a link file (`.webloc`, `.url`, `.inetloc`), a name with two extensions ending in an executable or script type, a declared type that does not fit a common extension, a declared type that is a program, script, disk image or page that runs script, and a name ending in a space or a dot. A name over 255 UTF-16 units is not read by these name checks: the finding says it is too long to check. | Anything about the contents: nothing looks inside files or images, and the name and type are both what the sender declared. |
| Unchecked part | Where a check stopped short: more findings of one kind in one field than are listed (see below), and the part of a body, subject, sender name or attachment name past the wording check's limit. The text there is still shown in full. | It is informational; it says nothing about what the unchecked text says. |
| Text past the card excerpt | The part of the body after the 500-character excerpt, which nobody who decided on the card saw. | It is informational only; it says nothing about what the text says. |
| Text past the default cut | The part of the body after Izzy's default view, which Izzy reads only from the full-body file and which the classifier never saw. | Same: informational. |

Every finding in the body also says whether it lies above, below or across Izzy's default cut, and whether it is past the card excerpt.

The checks are bounded, so that a hostile email cannot make the analysis slow or large, and what a bound leaves out is always said:

- Each check lists at most 500 findings of one kind in one field (body, Subject, sender name, or one attachment name). For each kind with more, one "unchecked part" finding says how many were left out.
- The wording check reads at most the first 200,000 UTF-16 units of a field, and stops sooner if its normalised copy of the text reaches 400,000 units. One "unchecked part" finding covers the rest.
- A link over 2,048 UTF-16 units is not parsed, and an attachment name over 255 UTF-16 units is not read by the name checks; each gets a finding that says it was too long to check. The evidence shown for such a link or name is its first 255 units.

### The Review and Unsafe cards

- The body excerpt (the first 500 characters, never more than 1,000 UTF-16 units) is in a code block, so Discord shows it as raw text and renders no Markdown. A run of three or more backticks in it is replaced by apostrophes so it cannot close the block, and the classifier's reason on the Unsafe card gets the same treatment so it cannot open one. An empty body shows "(empty body)".
- A line `**Findings:** …` gives the total and the count per kind, most serious first, for example `3 findings: 1 suspicious link, 2 runs of invisible characters`, or `No findings`. The two position notices (past the card excerpt, past the default cut) are not counted; when the body continues past Izzy's default view, the line ends with ` · body continues past Izzy's default view`. On the Unsafe card the `**Reason:**` line stays first. **"Findings: could not be computed"** means Izzy could not read and analyse the message after three tries; it does not mean there are none. Open the preview, or look at the mail itself.
- The From and Subject values show the sender's Markdown, masked links included, as plain text. They are cut at Discord's limit (1,024 characters) with a "…", an empty sender or subject shows "(no sender)" or "(no subject)", and the classifier's reason and the findings line are cut so the whole card always fits, rather than failing to post.
- When the preview is published and a link token was saved, the card has the **Open full preview** button. If the token could not be saved after three tries, or the preview is not published yet, the card is posted with its four buttons and no fifth. Preparing the card never stops it from being posted. Each failed step leaves one line in the log (mailbox, uid, the error; never a token).
- Pressing a button on a card whose message is no longer in the mailbox it names (moved or already handled elsewhere) replaces the card with "Message no longer in <mailbox>" and changes nothing. Any other failure of a button is told to the admin privately, and the card keeps its buttons.

## What Izzy does with Tailscale

At startup, in the background (startup never waits for it; the examples use the default port, 8787):

1. Finds the Tailscale CLI: `tailscale` on `PATH`, otherwise `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.
2. Runs `tailscale status --json` and checks that Tailscale is connected, that the Mac has a MagicDNS name, and that HTTPS certificates are enabled. It reads your login (the Mac owner's) from the same output.
3. Runs `tailscale serve status --json` and stops here if either:
   - **Funnel** is on for the Mac's HTTPS port. Publishing a path on a funnelled host would put previews on the public internet, and a plain `tailscale serve` on that port would also switch your Funnel off.
   - Something else already answers at Izzy's path, `/izzy-preview-8787` (or `/izzy-preview-8787/`): any handler that is not a proxy to Izzy's own `http://127.0.0.1:8787`. Izzy never replaces a mount it does not own. A leftover of its own (same path, same target, from a crash) is fine and gets replaced.
4. Starts the preview server on `127.0.0.1:8787`. If the port is taken, it stops here.
5. Runs `tailscale serve --bg --https=443 --set-path=/izzy-preview-8787 http://127.0.0.1:8787`, then `tailscale serve status --json` again to confirm the mount is there. If that check fails or times out, Izzy removes the mount it just added and stops the server, so a failed start leaves nothing behind.

Each command has a hard 5-second limit: a command still running then is sent SIGTERM (and SIGKILL a second later), and Izzy moves on without waiting for it, so neither startup nor shutdown can hang on Tailscale. Any failure is logged as one line, `Draft preview disabled; approval cards will carry no preview links`, with the reason (for example, the one telling you to turn on HTTPS certificates), and Izzy runs on without previews. That covers the inbound cards too.

The path includes the port, so two copies of Izzy on one Mac (say the deployed one on 8787 and a development checkout with `EMAIL_PREVIEW_PORT=8788`) publish at `/izzy-preview-8787` and `/izzy-preview-8788` and never touch each other's mount. Two copies must not share a port; the second would fail to bind anyway.

Izzy only ever adds or removes its own `/izzy-preview-<port>` path on port 443. It never runs `tailscale funnel`, never touches other paths or ports you serve, and never changes any other Tailscale setting. `--bg` makes the mount survive Tailscale restarts.

At shutdown Izzy reads `tailscale serve status --json` again and, only if the path still proxies to its own port, runs `tailscale serve --https=443 --set-path=/izzy-preview-8787 off` (removing only that path); if someone has since pointed the path elsewhere, it leaves it alone and logs that it did. Then it stops the server. If Izzy crashes, the mount stays behind and points at nothing until the next start replaces it. To remove it by hand, run that same `off` command.

## Settings

All are optional environment variables, read at startup.

| Variable | Default | Meaning |
|---|---|---|
| `EMAIL_PREVIEW` | `auto` | `off` turns both previews off completely: no server, no Tailscale commands, no buttons. |
| `EMAIL_PREVIEW_PORT` | `8787` | The local port the server listens on (always `127.0.0.1`), which also names the tailnet path, `/izzy-preview-<port>`. Change it if something else uses 8787, and give each copy of Izzy on the same Mac its own port. |
| `EMAIL_PREVIEW_ALLOWED_LOGINS` | your login | Comma-separated Tailscale logins (e.g. `craig@example.com`) allowed to open previews. Replaces the default. |
| `EMAIL_PREVIEW_TTL_HOURS` | `168` | How long a draft link works after the draft was saved (7 days). |
| `EMAIL_PREVIEW_INBOUND_TTL_HOURS` | `168` | How long an inbound link works after the mail server received the message (7 days). Counted from the time WildDuck received it, never from the message's Date header, which the sender controls. |
| `EMAIL_PREVIEW_PUBLIC_BASE_URL` | unset | Manual mode; see below. |

The default allowlist is the login Tailscale lists for the Mac's owner. If the Mac is a tagged device, that is not you, so previews would answer 403; set `EMAIL_PREVIEW_ALLOWED_LOGINS` to your login instead. If Tailscale lists no owner login at all, Izzy disables the preview and says to set it.

### Manual mode

If you would rather publish the server yourself, set `EMAIL_PREVIEW_PUBLIC_BASE_URL` to the `https://…` address your own `tailscale serve` gives it (it must be `https`; a trailing slash is fine). Izzy then runs no Tailscale commands at all: it only starts the server on `127.0.0.1:<EMAIL_PREVIEW_PORT>` and builds links under your address. For example:

```bash
tailscale serve --bg --https=443 --set-path=/preview http://127.0.0.1:8787
EMAIL_PREVIEW_PUBLIC_BASE_URL=https://<mac-name>.<tailnet>.ts.net/preview
```

In manual mode the logins allowlist applies only if you set `EMAIL_PREVIEW_ALLOWED_LOGINS`; unset, anyone on your tailnet who has a link can open it. Use `serve`, **never `funnel`**.

## When a link stops working

A link is tied to one version of one draft, or to one message in one mailbox. It carries a random 43-character token that is stored only in the message's hidden WildDuck metadata and is checked on every request. The server reads the message live from WildDuck each time and stores nothing, so restarting Izzy does not break links.

### Draft links

| What happened | The link now answers |
|---|---|
| Izzy edited the draft | Not found. The edited draft gets a new token, and the card's button is updated to the new link. |
| The draft was deleted or sent | Not found. |
| You approved or rejected it | "This draft has been approved or rejected." |
| The TTL passed | "Preview link expired." |
| Izzy is stopped | The page doesn't load, until Izzy is running again. |

### Inbound links

| What happened | The link now answers |
|---|---|
| You pressed Trash, Junk or Allow (or Allow + Allowlist), or anything else moved the message out of Review or Quarantine | "Not found." The message is no longer in that mailbox, and the same answer is given for a wrong token, so a link says nothing about what exists. |
| `EMAIL_PREVIEW_INBOUND_TTL_HOURS` passed since the mail server received the message | "Preview link expired." A message whose received time is missing or unreadable counts as expired. |
| Izzy is stopped | The page doesn't load, until Izzy is running again. |
| The mail server cannot be read | "Could not read the message from the mail server." (a 502); try again. |
| The page could not be built | An error ("Could not build the preview.", a 500) and one log line (mailbox, uid; never the token). You never get a partial page. |

## Security notes

- The token is the key. Anyone who has a link and passes the logins allowlist can open that message's preview until the link stops working. Don't paste links outside Discord.
- The allowlist relies on the `Tailscale-User-Login` header that `tailscale serve` adds (it strips any copy the client sent). Any process running on the Mac itself can connect to `127.0.0.1` directly and forge that header, so the allowlist protects against other tailnet users and devices, not against software on the Mac. The token is still required either way.
- Izzy refuses to publish when Funnel is on for the Mac's HTTPS port, so previews are never reachable from the internet through its own setup.
- The draft's HTML is shown in a sandboxed frame with a strict Content-Security-Policy: it cannot run script, load remote images or reach Izzy's page. Attachments always download (never open inline) and are streamed from WildDuck without a size limit.
- An inbound token lives in the message's hidden WildDuck metadata and is bound to its mailbox and uid. WildDuck carries metadata along when a message moves, so a link made for one mailbox or uid never opens a message at another. The server also checks it in constant time and writes nothing when you open the page.
- The inbound page has the same strict Content-Security-Policy minus the frame: no script, no remote resource, no images.
- Inbound attachments always download as a generic binary file (`application/octet-stream`), whatever type the sender declared, in a sandboxed response, with each invisible character, quote, backslash, line break and lone surrogate in the saved name replaced by `_` (never removed, so neighbouring characters cannot join into a new extension). **They are not scanned.** Opening a downloaded file is at your own risk; a deceptive-name finding is a hint, not a check of the file.
- Pages are marked `no-store` and `no-referrer`, so browsers neither cache them nor leak the link to other sites.
- The inbound handler's log lines carry the error's class name and, for a WildDuck error with one, its HTTP status, never the error message, which can hold WildDuck's response body.
