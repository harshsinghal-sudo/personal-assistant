# Personal Assistant

A Mac menu-bar app that works as a personal assistant. It learns what matters to you from what you act on, remembers what you tell it and what you've promised, and keeps a short list of what needs you. While your Mac is awake it watches Slack, Gmail and Google Calendar, and brings each thing with an answer already drafted, or the answers to choose from: you press a button, or edit first. You can also ask it anything: the LLM, any tool-capable model on OpenRouter, searches and reads Slack, Gmail, Google Calendar and Google Drive through their providers' own MCP servers, and answers with links. Reading runs on its own; nothing is sent or changed without your press.

- Use it from a phone, or with others: [Host it](#host-it)

## Use it

Build the app once (see [Build the app](#build-the-app)), then open `out/mac-arm64/Assistant.app`, or drag it to Applications first. It lives in the menu bar.

- **For you:** the few things that need you, the most pressing first: five at once, and the next moves up as you finish one. Each says why it's here ("Asks you to decide · Wanted today"), what happened, and has a drafted reply with its button (**Reply in thread**, **Draft reply**, **Join**), or two or three answers to pick from. Also **Ask about it**, **Remind me** and **Done**. **Can wait** below holds the rest for three work days.
- **Teach it:** **Not important** and **This matters** change what it shows from then on, with **Undo**, and it offers a rule for that person or channel. It also learns quietly from what you answer.
- **On your plate:** what you promised, what you're waiting for and what you have to do, picked up from your own Slack messages and chats or added by hand. A promise comes up two hours before it's due. Say "on Monday instead" in a chat and it moves.
- **Quick panel:** press **⌃⌥Space** (changeable in Settings), type, press ⏎. The answer streams in. Esc or the hotkey hides it. In chat, "remind me at 4 to call Priya" sets a reminder and "what's open?" lists For you.
- **Memory:** everything it knows about you, what it learned about what matters to you, and a search over all of it. Correct or delete anything.
- **Notes and skills:** paste a meeting transcript into a chat and write "make a note of this meeting" under it. It summarizes the meeting and saves the summary on the **Notes** page, with **Undo** in the reply. How it does each job is a **skill**, a Markdown file you can read and change on the **Skills** page. Say "from now on, put the action items first" and it writes the change for you to approve.
- **Main window:** For you, Memory, Notes, Skills, your chats, and **Settings**. The menu-bar icon shows the count and has **Check now** and **Pause alerts for 1 hour**.

Set it up in Settings:

1. **Answers:** paste an OpenRouter key (get one at [openrouter.ai/keys](https://openrouter.ai/keys)) and pick a model. `OPENROUTER_API_KEY` in the environment works too.
2. **Tool servers → Slack:** follow the steps shown. You create an internal Slack app in your own workspace from the copied manifest, turn on its Slack MCP Server, and get your workspace admin's approval. Then paste its Client ID and Secret, and press **Connect**.
3. **Tool servers → Google Workspace** (optional): press **Connect** and sign in once for Gmail, Calendar and Drive. The Google app comes with this repo, so there's nothing to create. The assistant reads mail, calendar and files, and writes Gmail drafts after you approve each one. It doesn't send email.

   The Google app is in testing, so ask the repo's owner to add your Google email first, and sign in with that account. Google warns that it hasn't verified the app; continue past that. Every 7 days you press **Connect** again. To use a Google app of your own, press **Use my own app instead**.
4. **About me:** press **Fill from Slack**, add your work areas (**Suggest** proposes the search terms), key people and how you write, then **Save**. The assistant reads this before every request, and uses it to decide what needs you and to draft in your voice.
5. **Awake mode** (on by default): what to watch (Slack mentions and DMs, Gmail inbox, Calendar), how often (every 3 minutes), the morning brief's time on work days (9:30), how many things to show at once (5) and how often it may interrupt you (3 times a day). **Send Slack replies** lets a reply's button post as you; it needs Slack disconnected and connected again, and the `chat:write` user scope on the Slack app (OAuth & Permissions → User Token Scopes). Without it, the button copies the reply and opens the thread for you to paste.

**What it remembers.** Facts you tell it, in passing or with "remember that…", decisions, what you're carrying, and your chats with it. Each new thing is shown in the reply with **Undo**, and the Memory page lists it all. It never keeps other people's messages, only its own one-line summary on a card, and never passwords or keys. Personal facts are kept apart from work ones and never go into a message it drafts. It also keeps the people and channels it has seen in Slack (names and ids only), so "tell Priya in #kyc-ops" needs no search.

**The first time it runs** it reads about a month of your own Slack, with your sign-in and without changing anything, to see whom you usually answer. It keeps only the counts.

Other MCP servers can be added with **Edit mcp.json**. Tokens they need go in **Secrets** and are used as `${secret:NAME}`.

The app isn't signed with a Developer ID. It's built from Electron's own binaries, unchanged. Because of that, the macOS keychain sees it as the same program as `npm start` and lets it read your saved key and sign-ins without asking.

Don't re-sign the built app. A new signature makes the keychain ask for your login password on every launch, and the app stays frozen, with a blank window, until you answer.

## Build the app

You need Node 24 (see `.nvmrc`).

```bash
npm install
```

```bash
npm run package
```

This writes `out/mac-arm64/Assistant.app`.

## Connect Google and Slack

This public repo comes without a Google client or a Slack app, so you make your own. **Settings** in the app has the steps for each. In Google Auth Platform, add your own email under **Test users**; while the project is in testing, you sign in again every 7 days.

**Never commit a filled-in `src/main/mcp/sharedApps.json` to a public repo.** In a private copy for your team, `npm run share-apps -- google` puts your Google client's ID and secret there, so the others only press **Connect**. Google's rules forbid putting that secret in a public repo.

**Slack** isn't shared: everyone makes their own Slack app. It can be, for people in one workspace, because Slack lets only the workspace that made an app use its MCP server. Turn on **PKCE** for the app (OAuth & Permissions), which lets people sign in without its secret and can't be turned off again. Then run `npm run share-apps -- slack` and commit the file.

## Host it

The same assistant can run on a server for up to five people, who open it as a web app on a phone or computer. Everyone has their own passcode, chats, memory and sign-ins. The Mac app keeps working on its own, with its own data: chats and memory aren't shared between the two.

**Try it on your Mac first.** Add yourself, and keep the passcode it prints, because it's shown only once:

```bash
npm run server:setup -- jai
```

```bash
npm run server
```

Then open http://localhost:8787. Only your Mac can reach it.

**Put it on [Railway](https://railway.com).** The free plan includes $5 of usage a month. Connect your GitHub account when you sign up: accounts Railway can't verify have limited internet access, and the assistant needs it.

1. Run `npm run server:setup -- <name>` for each person. It writes `.env.server`, which git ignores.
2. In Railway, make a project from this GitHub repo. It builds from the `Dockerfile` by itself. The first deploy crashes with a message until the next steps are done; that's expected.
3. In the service's **Settings**, choose the region under **Scale** (Singapore is the closest to India) before adding a volume, and set the **Healthcheck** path to `/health`.
4. **Volume:** right-click the service, choose **Attach volume**, and mount it at `/data`. Everyone's data lives there.
5. **Networking → Generate Domain**, with port `8080`. The address is what people open.
6. **Variables → Raw Editor** (the service's own tab, not the project's shared variables): paste what's in `.env.server` and add `PORT=8080`. Add `OPENROUTER_API_KEY` if everyone should share one key; otherwise each person saves their own in Settings. Then press **Deploy**.
7. **Google:** a client made for the Mac app is for desktop apps and won't work here. In [Clients](https://console.cloud.google.com/auth/clients), create a **Web application** client, tick **Use this client for an AI-powered agent**, and add `https://<your address>/oauth/callback` under **Authorized redirect URIs**. Put its ID and secret in Railway as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. While the audience is in testing, only test users can connect, and again every 7 days.
8. **Slack:** each person follows the steps in Settings. An app made for the Mac works too: add the same `/oauth/callback` address under OAuth & Permissions → Redirect URLs. If everyone is in one workspace, set `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET` and they only press **Connect**.

**On a phone,** open the address and add it to the Home Screen (iPhone: Share → **Add to Home Screen**), open it from there and type the passcode. Then turn on **Settings → Notifications here**. iPhones allow notifications only for apps on the Home Screen, from iOS 16.4.

**Before you put real data on it**

- **Whoever runs the server can read everything on it.** Keys and sign-ins are encrypted with `ASSISTANT_KEY`. Chats, memory and cards are not, beyond what Railway does for its disks. Everyone on it should know that, and work data there needs your company's OK.
- **It's stored outside India.** Railway has servers in the US, the Netherlands and Singapore. You can choose during the trial, but not on the free plan.
- **Keep `.env.server` safe.** Without `ASSISTANT_KEY`, everyone has to add their keys and connect again.
- **Free services sleep** after 5 to 10 minutes without outgoing traffic. Checking every 3 minutes keeps it awake. If nobody has Slack or Google connected with awake mode on, or the checks are more than 5 minutes apart, reminders can wait until someone opens the app.
- **Everyone shares one time zone,** the `TZ` variable.
- **Backups** are made daily and the last three kept, in `backups/` beside each person's data. They're on the same volume, so they help with a bad update, not with a lost volume.

To give someone a new passcode, run `npm run server:setup -- <name> --new-passcode`; to remove them, `--remove`. Then update `ASSISTANT_PEOPLE` in Railway. Their old passcode and every device signed in with it stop working.

## Develop

```bash
npm start
```

`npm run dev` does the same with live reload of the windows.

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run e2e
```

`e2e` opens the panel, types a question and waits for the streamed answer, several times in a row. It needs `OPENROUTER_API_KEY` set. It uses a throwaway data folder, so your chats aren't touched. Run it against the packaged app with `npm run e2e -- --app out/mac-arm64/Assistant.app`, and on another model than the default with `--model qwen/qwen3.7-flash`. With `--port 9533` a second one can run at the same time.

## Where things are

- `src/main/`: the main process. `brain/` runs the LLM and its tools, `awake/` is awake mode (watching, briefs, Go, follow-ups, the morning brief), `importance/` decides what needs you and learns from what you do, `memory/` is what it knows, what you're carrying and what happened, with search by meaning and by word, `skills/` plans a request and runs its skills, `mcp/` connects tool servers (Slack's and Google's are built-in presets), `store.js` is the database (SQLite, built into Node), `secrets.js` keeps keys encrypted with the macOS keychain.
- `src/server/`: the web version: passcodes, one assistant per person, sign-ins, notifications and backups. It runs the same `src/main/core.js` as the Mac app.
- `prompts/extract-actions.md` turns a request into steps, and `skills/` holds one Markdown file per skill (see [skills/README.md](skills/README.md)).
- `src/renderer/`: the quick panel and main window (React, Tailwind), also used by the web version.
- `mcp-servers/demo/`: a small tool server for trying tools and approval cards. Add it in Settings → Edit mcp.json.
- Your data: `~/Library/Application Support/voice-assistant/` (the folder keeps its earlier name so existing chats and sign-ins carry over). Notes are in its `notes/` folder, and skills you added or changed in `skills/`.
