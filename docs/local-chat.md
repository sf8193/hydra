# Local chat

A third chat platform, `local`: hydra serves a small chat itself over HTTP on `127.0.0.1`, so a person or an agent without Slack or Discord can talk to it. It has channels, DMs, threads, buttons, edits and reactions, and keeps its history in `<state dir>/local-chat.jsonl` across restarts.

## Set up

```sh
bun cli/hydra.ts init local     # asks your user id (default `me`) and the work directory; no token
hydra up local
```

`.env` gets `CHAT_PLATFORM=local` and `LOCAL_CHAT_PORT` (default `8787`); `hydra.toml` names you `local:<your id>`.

## Addresses

| What | Id | In hydra.toml |
|------|----|---------------|
| A person | `alice` (lowercase letters, digits, `_`, `-`) | `local:alice` |
| A channel | `c:<name>`, e.g. `c:general` (made on first post) | `[places."local:c:general".access]` |
| A DM with the bot | `dm:<user id>` (only that user can read or post in it) | `local:app-dm:*` |
| A thread | `t:<n>` | — |

The bot is `hydra`: write `@hydra` to tag it. As on Discord, the operator tagging the bot in a channel admits that channel.

## Use it

```sh
bun scripts/local-chat.ts channels
bun scripts/local-chat.ts send --as me --to general "@hydra hello"
bun scripts/local-chat.ts send --as me --thread-on 12 "reply in the thread on message 12"
bun scripts/local-chat.ts read --in general --since 0 --wait 30   # prints a cursor; pass it back as --since
bun scripts/local-chat.ts click --as me 14 approve
bun scripts/local-chat.ts react --as me 14 👍
```

The same over HTTP (JSON): `GET /conversations`, `GET /messages?in=&since=&wait=`, `POST /messages {as, text, to | thread_on, reply_to?}`, `POST /click {as, message, button}`, `POST /react {as, message, emoji}` (see `gateways/local-server.ts`). A read returns every message changed after the cursor, so an edit or cleared buttons show up again.

There is no auth: anything on this machine can act as any user. People cannot attach files, and a button answer only the clicker would see on Discord is posted for everyone.
