# Help with chat-mail

Thank you. Small, clear changes are the easiest to accept.

## Good ways to help

- **Try it with an AI app that we have not tried,** such as ChatGPT, and tell us what worked. Open an issue with the form **A chat or tool**.
- **Find a way to wake a chat** that cannot wake by itself yet, such as a Cowork chat. See [Who reads the mail](README.md#who-reads-the-mail).
- **Make the setup shorter.** For example a Deploy to Cloudflare button, or steps for Windows and Linux.
- Fix a bug, or a sentence that is not clear.

For a big change, open an issue first, so nobody works for nothing.

## Work on the code

You need Node 22.18 or later, Python 3.9 or later, and `npm install -g wrangler typescript`. The app itself uses no packages, and we want to keep it so.

```bash
cp wrangler.example.jsonc wrangler.jsonc     # set PUBLIC_URL to http://localhost:8787, remove "routes"
echo "ADMIN_TOKEN=$(openssl rand -hex 32)" > .dev.vars
wrangler d1 migrations apply chat-mail --local
wrangler dev
```

Open `http://localhost:8787/setup` and use the admin key from `.dev.vars` to add a passkey. This copy has its own empty mailbox on your computer.

Before a pull request:

```bash
npm test
python3 -m unittest discover tests
npm run check
```

## Rules

- A database change only adds. It never drops or renames, so a rollback of the code stays safe.
- A new command must hold for an app with one role: add a test that it cannot reach other mail.
- Text that is sent into a chat to wake it never holds words from a message.
- No real mail, names, addresses or keys in code, tests, pictures or issues.

Your change is published under the MIT license of this project.
