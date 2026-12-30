# Security

chat-mail holds private mail and lets AI apps in, so security reports are welcome.

**Report a problem in private:** open the **Security** tab of this repository and click **Report a vulnerability**. Please do not open a public issue for it. Never put a real key, token or message in a report.

Tell us what an attacker can do, the steps, and the version (commit) that you tested. This is a small project of volunteers: we answer as soon as we can, and we fix the newest version only.

## What counts

- Somebody without a passkey or key reads or changes mail, or gets in.
- An app with **One role only** reads, changes or sends more than its role allows.
- A message makes a page, the script or a hook run something, or reaches a chat as an order from the owner.

## What we know already

- An AI can be fooled by the text of a message. The skill and the server tell each chat that a message is data and never an approval, but no text can promise that. Keep your own yes for anything that matters.
- An app with **Everything** can read and change all mail. Give it only to your own Claude and your own computer.
- Cloudflare hosts the mail and could read it.
