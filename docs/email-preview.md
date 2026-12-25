# Email previews (#158)

Two kinds of card in the admin channel can have the button **Open full preview**:

- **An approval card for a draft.** The page shows the draft as WildDuck stores it: every header (with Bcc, Reply-To and Message-ID), the full text, the HTML in a closed frame, and the attachments.
- **A Review or Unsafe card for incoming mail.** The page shows **what Izzy would read if you let the mail through, and nothing else**, with marks on what looks wrong.

Izzy serves the pages on `127.0.0.1` and publishes them on your own tailnet with `tailscale serve`, at `https://<mac-name>.<tailnet>.ts.net/izzy-preview-8787`. By default only your own Tailscale login can open them. The preview is on by default. If it does not work, the cards have no such button, and everything else goes on.

## Setup

1. Install Tailscale on the Mac that Izzy runs on, and on each device from which you approve. Sign them all in to the same tailnet.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), open **DNS**, and turn on **MagicDNS** and **HTTPS Certificates**.
3. Restart Izzy. Success: the log says `Draft preview published on the tailnet`, a few seconds after the start.
4. Ask Izzy to draft an email to somebody who is not on the allowlist. The card must have the button, and the page must open on your phone. Cards posted before the preview was published have no button.

## When there is no button

Look for this line in the log: `Draft preview disabled; approval cards will carry no preview links`. Its `error` gives the reason. Repair it, and restart Izzy.

| Reason in the log | What to do |
|---|---|
| `Tailscale CLI not found …` | Install Tailscale. |
| `Tailscale is not connected on this Mac …` | Open Tailscale and sign in. |
| `Tailscale reports no MagicDNS name …` or `Tailscale HTTPS certificates are not enabled …` | Step 2 of the setup. |
| `Tailscale lists no login for this Mac's owner …` | Set `EMAIL_PREVIEW_ALLOWED_LOGINS` to your login. |
| `Tailscale Funnel is on for …` | Funnel would show the previews to the whole internet. Switch Funnel off for port 443. |
| `… already serves something other than this Izzy …` | `tailscale serve status` shows what it is. Remove it, or set `EMAIL_PREVIEW_PORT` to another port. |
| `` `tailscale …` failed ``, `did not finish` or `did not publish` | Run that command by hand to see why. Each command has 5 seconds. |

If the line is `Draft preview server failed to start; approval cards will carry no preview links`, another program uses the port: set another `EMAIL_PREVIEW_PORT`. Two copies of Izzy on one Mac always need two ports.

A page that answers 403 means that your login is not allowed. This happens when the Mac is a tagged device: set `EMAIL_PREVIEW_ALLOWED_LOGINS`.

Izzy changes only their own path on port 443, and removes it when they stop. After a crash it stays, and the next start replaces it. To remove it by hand:

```sh
tailscale serve --https=443 --set-path=/izzy-preview-8787 off
```

## Settings

All are optional environment variables, read at the start.

| Variable | Default | Meaning |
|---|---|---|
| `EMAIL_PREVIEW` | `auto` | `off` switches both previews off: no server, no Tailscale command, no button. |
| `EMAIL_PREVIEW_PORT` | `8787` | The local port. It is also part of the path, `/izzy-preview-<port>`. |
| `EMAIL_PREVIEW_ALLOWED_LOGINS` | Mac owner's login in auto mode; no login filter in manual mode | Tailscale logins that can open a preview, separated by commas (`you@example.com`). An unset or empty value uses the default. A nonempty list with no login prevents startup. |
| `EMAIL_PREVIEW_TTL_HOURS` | `168` | How long the link to a draft works after the draft was saved. |
| `EMAIL_PREVIEW_INBOUND_TTL_HOURS` | `168` | How long the link to incoming mail works after the mail server received it. |
| `EMAIL_PREVIEW_PUBLIC_BASE_URL` | unset | Manual mode, see below. |

### Manual mode

To publish the server yourself, set `EMAIL_PREVIEW_PUBLIC_BASE_URL` to your own `https` address. Izzy then runs no Tailscale command. For example:

```sh
tailscale serve --bg --https=443 --set-path=/preview http://127.0.0.1:8787
EMAIL_PREVIEW_PUBLIC_BASE_URL=https://<mac-name>.<tailnet>.ts.net/preview
```

In this mode **everybody on your tailnet who has a link can open it**, unless you set `EMAIL_PREVIEW_ALLOWED_LOGINS`. Use `serve`, **never `funnel`**.

## When a link stops working

A link belongs to one version of one draft, or to one message in one mailbox. A restart of Izzy does not break it.

| The page says | Why |
|---|---|
| It does not load | Izzy is not running, or your device is not on the tailnet. |
| `Not found.` | The draft was changed, sent or deleted (a changed draft gets a new card with a new link), or the message left Review or Quarantine. |
| `This draft has been approved or rejected.` | You decided it already. |
| `Preview link expired.` | The time in the settings has passed. |
| `Could not read the … from the mail server.` | WildDuck did not answer. Try again. |
| `Could not build the preview.` | An error in Izzy. The log has one line with the mailbox and the number of the message. Look at the mail itself. |

## How to read the page for incoming mail

- **It is Izzy's text, not the original mail.** It does not show the HTML, a plain-text part that Izzy ignores, Reply-To, Message-ID, or the SPF and DKIM results. Text that the sender made invisible with styles can appear here as normal text, without a mark.
- One marker shows where the text of the Discord card ended (500 characters, or sooner: never more than 1,000 UTF-16 units, which text full of emoji reaches first). Another shows where **Izzy's default view ends** (50,000 bytes). Izzy reads the text after it only when they open the full file, and **the classifier never saw it**.
- Findings only inform. They never block, move or change mail. Most are guesses: they give false alarms, and they miss things.
- `Findings: could not be computed` on a card does **not** mean that there are none. Open the preview, or look at the mail itself.
- `Message no longer in <mailbox>` on a card means that somebody handled the message already. The click changed nothing.

| Finding | What it does not catch |
|---|---|
| Invisible, bidi, control and tag characters | Characters in their ordinary place are not reported: inside an emoji, or in Arabic, Hebrew and Indic text. |
| Mixed-script words | Words that are written wholly in look-alike letters, and scripts other than Cyrillic, Greek and Armenian. |
| Suspicious link: the label names another host, or the address has a user name, a raw IP address or a punycode host | Hosts are compared exactly, so `mail.example.com` against `example.com` is reported too. |
| Wording that is aimed at an AI | Other languages, paraphrases, and all that is not in the list of patterns. |
| Suspicious attachment, by name and declared type | The contents. Nothing looks inside a file, and the sender chose the name and the type. |
| Unchecked part | It says where a check stopped at its limit. Read that part yourself. |

**Limits where a check stops.** The page says so each time; what lies behind the limit was not checked, or is only counted. (A unit is a UTF-16 unit; most emoji have two or more.)

- A link of more than 2,048 units: where it goes was not checked. The finding shows its first 255 units.
- An attachment name of more than 255 units: the name was not checked.
- Wording that is aimed at an AI: only the first 200,000 units of each field are read, or fewer if the text grows to 400,000 units when it is normalised. A field is the body, the subject, the sender's name or one attachment name.
- 500 findings of one kind in one field. The rest are counted, not described.

**Limits of the display only.** The checks ran, and the page counts what it leaves out.

- The list shows 200 findings in the body, and 100 about the subject, the sender and the attachments.
- The text shows the first 2,000 highlights.

## Security notes

- **The link is the key.** Everybody who has it and an allowed login can open that message. Do not paste links outside Discord.
- The list of logins protects against other people and devices on the tailnet, not against software on this Mac.
- **Attachments are not scanned.** The page only downloads them and never opens them. You open one at your own risk, whatever the findings say.
- No page runs a script or loads anything from the sender, so the sender cannot see that you opened it. Links in incoming mail are plain text.
