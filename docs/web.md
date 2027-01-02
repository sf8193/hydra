# Web app

A page in your browser, and on your phone, for talking to Claude Code sessions that run on your own computer. No Discord or Slack, no bot token. You write in the main chat, start sessions, read what they do and answer what they ask.

**Sessions run commands on your computer without asking first.** Anyone who can use the page can make them do so. Read [Who can reach it](#who-can-reach-it) before you open it to a phone.

## What you need

- macOS or Linux. These steps were followed on macOS only.
- [Bun](https://bun.sh), the version in [`.tool-versions`](../.tool-versions), on your `PATH`.
- [tmux](https://github.com/tmux/tmux) (Linux: 3.2 or later).
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) 2.1.80 or later, and a Claude account to sign in with.
- On a Team or Enterprise plan, `"channelsEnabled": true` in Claude's [managed settings](slack.md#run). Without it Claude drops your messages without an error.

## Start it on your computer

**1. Get the code.** Use the address of this repository, and `-b <branch>` if the web app was shared with you as a branch.

```bash
git clone <repository address> hydra
cd hydra
bun install --frozen-lockfile
```

**2. Give hydra's sessions their own Claude setup**, apart from your own Claude. This opens Claude: pick a theme, sign in, choose **Yes, I trust this folder** (the default is No), then type `/exit`.

```bash
mkdir -p "$HOME/hydra-work" && cd "$HOME/hydra-work"
CLAUDE_CONFIG_DIR="$HOME/.claude-hydra" claude
cd -
```

**3. Let sessions run without permission prompts.** A session has nobody at its terminal, so a prompt would stop it. In `$HOME/.claude-hydra/settings.json`, add this key (make the file if it is not there):

```json
{ "skipDangerousModePermissionPrompt": true }
```

**4. Write hydra's two settings files.** `you` is only a name for you: lowercase letters, digits or dashes.

```bash
mkdir -p "$HOME/.hydra-web"
cat > "$HOME/.hydra-web/.env" <<EOF
SPAWN_CWD='$HOME/hydra-work'
CLAUDE_CONFIG_DIR='$HOME/.claude-hydra'
EOF
cat > "$HOME/.hydra-web/hydra.toml" <<EOF
operator = "operator"

[people.operator]
addresses = ["web:you"]
EOF
```

`SPAWN_CWD` is the folder sessions work in. Point it at your code if you like, but not at your home folder.

**5. Install and start**, from the `hydra` folder.

```bash
unset CLAUDE_CONFIG_DIR SPAWN_CWD   # an exported one would win over .env
bun cli/hydra.ts install web
```

It adds Claude's chat plugin, a `hydra` command in `~/.local/bin`, and a watchdog that starts hydra and restarts it if it dies. Its checks should end with no `✗`. Only if it then says to start hydra manually, run `bun cli/hydra.ts up web`.

If your `~/.zshrc` or `~/.bashrc` exports either of those, remove the export: it would win again later. Then open a new terminal. If `hydra` is still not found, add `~/.local/bin` to your `PATH`.

**6. Open <http://localhost:7433>**, type `hello` in the main chat and wait for the answer. If the main session alone dies, the watchdog brings it back within two minutes. To start a session, type `spawn: <what to do>`. `hydra --daemon web list` names the sessions. To watch one in a terminal: `tmux attach -t <name>` (`web-byte` is the main one).

### If a Discord or Slack hydra already runs here

The two run side by side. The web one keeps its state in `~/.hydra-web`, its tmux sessions are `web-daemon` and `web-byte`, and it listens on port 7433, and on 7434 once a phone is set up. A `hydra` command that names no platform means the other one, also while that is down: name this one, as in `hydra --daemon web list`. (Hydra doesn't see one whose state folder you moved with `HYDRA_STATE_DIR`: while that is down, a plain command still reaches this one.) Two things to keep:

- Keep the separate `CLAUDE_CONFIG_DIR` above. Hydra links its chat plugin to the checkout that runs it, so two checkouts sharing one folder would take it from each other.
- `install web` points the `hydra` command at this checkout. To point it back, run `bun cli/hydra.ts install discord` (or `slack`) in the other one.

Port taken? Add `HYDRA_WEB_PORT=7500` (and `HYDRA_WEB_REMOTE_PORT=7501` for the phone) to `~/.hydra-web/.env`.

## Open it on a phone

The computer and the phone both need [Tailscale](https://tailscale.com), signed in as you, and your Tailscale network needs HTTPS certificates on (admin console, under DNS). The computer has to stay awake. If `tailscale` is not found on a Mac, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

1. Add your Tailscale login to `~/.hydra-web/hydra.toml`:

   ```toml
   [gateways.web]
   tailscale_login = "you@example.com"
   ```

2. Run `hydra web phone`. It changes nothing: it says what is still missing and lists your devices and their addresses. Add the phone's two addresses under that login:

   ```toml
   tailscale_devices = ["100.64.0.7", "fd7a:115c:a1e0::7"]
   ```

3. `hydra restart web`, then `tailscale serve --bg 7434` (your remote port, if you changed it). Never serve 7433, the local port. Do not use `--tcp` or Funnel.
4. Run `hydra web phone` again. When it says Ready, open the address it prints on the phone and add it to the Home Screen: Share, **Add to Home Screen** on an iPhone; in Chrome on Android the ⋮ menu, **Add to Home screen**, then **Install** (a shortcut gets no alerts).
5. For alerts on an iPhone (iOS 18.4 or later) or in Chrome on Android, open the app from the Home Screen and tap **Turn on** at the top of Home.

More: [several computers in one app](../README.md#several-hydras-in-one-app), [hands-free with Siri](../README.md#hands-free).

## Tag hydra from Slack

Run `hydra --daemon web slack connect`. It opens Slack's app configuration token page, creates and installs a Slack app with `router = "main"`, backs up and writes `~/.hydra-web/.env` (mode `0600`) and `~/.hydra-web/hydra.toml`, asks to restart the web daemon (refusing while a run is in progress), and waits for your first channel tag and reply.

For manual setup, see [Slack connector](slack-connector.md#apps-in-hydra-toml).

## Checklist

A session working through three or more steps sends them, and the app shows "3 of 6": the list in the panel's Summary, the count on Home. It moves when the session sends it, so in a long stretch of work it can lag; Summary says how long ago it was sent, and Home does after 30 minutes. A session already running on Codex or Antigravity gets it after a relaunch.

## Preview

A `.html`, `.md`, `.svg`, `.mmd` or code file a session sends shows in the panel beside the chat. A code file, sent or named, is coloured by its extension. On a wide window it opens by itself, until you shut it in that chat; elsewhere the eye in the header, or a tap on the file, opens it.

A Mermaid diagram, a `.mmd` file or a ` ```mermaid ` block in a `.md` file, is drawn in the app's light or dark colours. Tap one in a `.md` file to zoom; **Code** or **Source** shows what it is written in. Flowcharts, sequence, state, class and ER diagrams, and bar and line charts (`xychart-beta`) can be drawn. One hydra can't draw whole stays as its source, and so does a block in a chat message.

A page is shut off from hydra and the network, and its scripts are off. **Run them** turns them on until you leave that version of the page (Safari 16.4 or later). A running page still can't read hydra, but it can send out what it holds and what you type into it, and a script that never ends can freeze the app on an iPhone until you close it.

A file a session names in a message, such as `web/chat.tsx:142`, is a link where hydra can tell which file it means: it opens in the same panel, at that line. hydra looks in the session's worktrees, then the folder it started in, then the git projects in that folder. It shows only plain text files up to 400 KB that sit in a git project there and that git does not ignore; never hidden files or keys. **Open in Cursor** is there for a browser on the computer hydra runs on.

Anyone who can open the app can read those files, a phone included.

## Minimize a question

A question that waits on you sits over the message box. To read the chat behind it, scroll up or press **Hide**: it goes down to one line. Press **Show** to open it again. It opens by itself when there is something new to decide or something is stuck; a plain reminder only adds to the count on the line.

## Groups

`[groups.<id>]` in `hydra.toml` sorts the session list and Home into sections you can fold; see [`hydra.example.toml`](../hydra.example.toml) for the keys. A chat in no group is under **Other**. To move one, open its menu (or ⌘K) and pick a group; the sessions under it follow. With no groups and at most one Slack app, the list stays flat.

When no key places a new chat, hydra asks a small model of the chat's own engine (Claude haiku, Gemini flash or Codex terra) to pick a declared group from its title and folder name. It runs in the background on your own sign-in, and your move always wins.

## Move a chat here

`hydra --daemon web move <name> --from discord` brings an idle Claude session from your Discord hydra into the web app, with its conversation, active holds, [waits](commands.md#a-session-that-waits-for-a-time) and worktrees, then stops it on Discord. Add `--dry-run` to see the plan first. PR watches are not moved; the command lists them.

A wait that falls due during the move wakes the session once, in the new chat, or in the old one if the move fails. If either hydra is too old to move waits, a session that has any is refused, and the command names them: update and restart that hydra, or cancel them first.

## Who can reach it

- **The page listens on this computer only** (`127.0.0.1`). Nobody on your network can connect to it.
- **It has no password here.** Every program and every user account on this computer can use it. Do not run it on a computer you share.
- **Other websites in your browser cannot drive it**: hydra checks where a request came from.
- **The phone address is closed until you set `tailscale_login`.** Then a request needs your Tailscale login and a device listed in `tailscale_devices`. Tailscale adds both facts; the phone does not choose them.
- **A listed device can do all that you can**: read every chat, type to any session and into its terminal, start sessions, merge a pull request a session asks about, change settings and restart hydra. The page has no button for who may come in, but a session can edit `hydra.toml`. **Treat a listed phone as full control of this computer.** If you lose it, take its addresses out of `hydra.toml` **and** remove it in Tailscale. Then run `hydra config check web`, and check the file for a device or login you did not add.

## Voice dictation

When `[voice]` is configured in `hydra.toml` (see [Voice dictation](../README.md#voice-dictation)), a mic button appears in Chat, Home Start, and Needs-You Reply boxes on browsers that support `MediaRecorder` and `getUserMedia` (iOS Safari / Home Screen PWA over Tailscale HTTPS, and desktop browsers). Recording stops automatically after 5 minutes; tap Stop to transcribe into your draft box without sending, or Cancel (`×` or `Escape`) to discard.

With [several hydras in one app](../README.md#several-hydras-in-one-app), if a remote hydra has no `[voice]` configured, the mic falls back automatically to Home's transcription endpoint.

## Name and icon

The gear under the sessions has a Name and icon section. Type a name, and pick one of hydra's three icons (Minimal, Engraved or Sculptural) or upload an image of your own: the name becomes the browser tab's title, the sidebar's brand and the app's name, and the icon becomes the app's, the sidebar's and the tab's, with the dot that shows a session needs you drawn over it (not in Safari, which reads the tab's icon once). Both apply at once, with no restart, and are kept in hydra's state folder, not in `hydra.toml`. Your image is cropped to its middle square, and picking one of hydra's icons removes it. **Use the default** puts back "hydra" and Minimal. Each of hydra's icons has a file of its own for each place: the tab, the Dock or Home Screen, and the sidebar ([brand/](../brand/README.md)). An app already added to a Home Screen may keep its old name and icon until it is added again.

## A Hydra app on this Mac

```bash
hydra web app
```

This puts an app called Hydra in `~/Applications`, the Applications folder of your home folder. Open it from Spotlight or drag it to the Dock. It shows this computer's web app in a window of its own, under its own icon in the Dock. Links to other sites open in your usual browser, **Open in Cursor** opens Cursor, and files you download ask where to go. While hydra is down the window shows the page as it last was, marked offline, or says that hydra isn't answering and keeps trying.

The app is built on your Mac when you run the command, which needs Apple's command line tools (`xcode-select --install`). Without them the app opens a window of Chrome, Edge or Brave instead, whichever it finds first, or your usual browser, and the Dock may show that browser's icon. The command tells you when it does this.

The app is a browser of its own, so it starts with none of what your usual one keeps: choose the look again. Alerts do not reach it. macOS should ask whether Hydra may use the microphone the first time you record.

**Run the command again** after you change the icon in [Name and icon](#name-and-icon), change `HYDRA_WEB_PORT`, or update hydra. Quit the app first. macOS may then ask about the microphone again. The app is always called Hydra, whatever name you set. `hydra uninstall web` removes it, and neither command touches another app called Hydra. What its window kept, recent chats included, stays in `~/Library/WebKit/hydra.web.app` and `~/Library/Caches/hydra.web.app` until you delete those two folders.

## Update, stop, remove

From the `hydra` folder:

```bash
git pull && bun install --frozen-lockfile && hydra restart web   # update
hydra down web                                                   # stop
```

**Going back to a hydra from before the web app:** first take `[gateways.web]` and any `web:` address out of every `hydra.toml` that hydra reads. An older hydra refuses the whole file for them. It also cannot run the web app: `hydra down web && hydra uninstall web` first.

`down` stops hydra and the main session. **Sessions you spawned keep running.** End each one first with `hydra --daemon web kill <name>`, using the names from `hydra --daemon web list`.

To remove it, end the sessions that way, then run the commands below. The two folders hold your settings and chats. Left behind: `~/hydra-web-daemon.log`, `~/hydra-web-byte.log`, `~/hydra-watchdog-web.log`, `~/hydra-watchdog.log` (a Discord or Slack hydra writes it too), the `PATH` line in `~/.zshrc`, and `~/hydra-work`, which is your own work.

```bash
hydra down web && hydra uninstall web
tailscale serve --https=443 off   # only if you served it
CLAUDE_CONFIG_DIR="$HOME/.claude-hydra" claude auth logout   # a Mac keeps the sign-in in its keychain
rm -rf "$HOME/.hydra-web" "$HOME/.claude-hydra"
rm "$HOME/.local/bin/hydra"       # unless another hydra uses it
```

## Known limits

- Signing in to Claude (step 2), signing out, and `tailscale serve` were not run while writing this page.
- A first install was not tried with the real macOS background starter (launchd).
- The page was tried in Chrome. It is **not proven in Safari**, on a real iPhone or Android phone, or with Siri.
- The computer asleep or off means no sessions and no alerts.
- Only Claude sessions are covered here. Codex and agy need their own sign-in: see the [README](../README.md).
- The watchdog on Linux needs systemd for your user: see [Linux startup](../README.md#linux-startup).
