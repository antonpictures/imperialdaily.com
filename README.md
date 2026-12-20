<div align="center">

<img src="assets/alice-ant.svg" alt="Alice — the SIFTA ant" width="112" height="112" />

# #SIFTA SuperIntelligence

### The Super Agent you can Call

Inference with a body: she hears you, sees your screen, remembers you,
answers out loud, and writes code with her own hands.

</div>

---

## Demo

https://github.com/user-attachments/assets/615e6306-0ce4-443e-a606-229e73505799

---

A model on its own is a mind with no life. It has no ears, no mouth, no eyes,
no hands, and no memory of yesterday. Give it those and it becomes something
you can **call** — a Super Agent.

This app is that body. The voice loop runs on your machine, the memory is
yours, the hands are your own shell, and the cast is a set of characters you
can bring onto the line.

## What a call is

```
LINE          inference channel for the whole call
 └─ OPERATOR  lead character who chairs it and whose credits pay
     ├─ CAST  characters who can join mid-call
     └─ TURNS who speaks next — pure, deterministic, unit-tested
```

Bring a character in by name ("bring Carlton on"): a guest speaks in their own
voice on their own turns, and the host never answers for them. Each character
is a folder with a `CHARACTER.md` — frontmatter for face, voice and brain, a
body for behaviour.

One line is one inference: every character on the call is served by it, so a
guest is a mask on the same mind, not a second model.

## The cast

| Character | Desk | What they are |
|---|---|---|
| **Alice** | Host | The organism herself; hosts by default |
| **Maria** | Family | Warm, plain-spoken, keeps you honest |
| **Radius** | Inference | Clear, measured answers on `tycho-1.0` |
| **Cleopatra** | Coding | OpenCode, with a brain of her own (Iceman) |
| **Carlton** | Coding | Kiro, dry and easygoing |
| **SpaceX** | Coding | Cursor's Auto routing, the builder's desk |
| **Codex** | Coding | Codex Altman |
| **The Octocat** | Coding | GitHub Copilot |
| **Hermes** | Research | Solar SIFTA, the long-context desk |

## Lines

| Line | Operator | Inference |
|---|---|---|
| Alice of SIFTA Free | Alice | local Ollama |
| Solar SIFTA Free | Hermes | Nous Portal (`upstage/solar-mini-4-5:free`) |
| Jensen's Girlfriend Free | Maria | NVIDIA |
| Radius | Radius | `tycho-1.0` |
| Cleopatra starring Tiffany Rothman | Cleopatra | OpenCode Go (`iceman-contributor-free`) |
| Jeff's Inception Free | Inception | an automatic line, from its saved key |
| Carlton / Codex / SpaceX / Octocat | the agent | the bound CLI agent |

A CLI line runs on the agent binary you already installed. Bring your own
provider key and any line can use it; a provider with a saved key and no line of
its own gets an automatic one.

## On a call, she

- **Hears you.** Mic → VAD (Silero) → streaming STT → Smart-Turn end-of-turn.
- **Sees.** Camera and screen frames go through `alice-vision` (full-res decode,
  EXIF strip, OCR); `alice-mirage` offers a second reading. A model without
  vision gets the reading, never a guess.
- **Answers out loud.** Streaming TTS (Kokoro, Supertonic, Pocket, Kitten, or
  your cloned voice) starts speaking while the reply is still being written.
- **Remembers.** History and memory live in your own store, not a vendor's.
- **Uses tools.** Web search, files, shell, skills, computer use.
- **Edits video.** Point a character at a folder of footage and a brief; the
  `video-edit` skill and its local ffmpeg engine cut, title, score and check a
  finished video, and `edit_video` hands it back as a downloadable file with an
  inline player (`docs/VIDEO.md`). The `one-shot-video` skill takes a whole
  request at once - "make a video about Skydive, footage in my Videos folder,
  storyboard in the Space Jason and I share" - resolves the named places, follows
  the storyboard and renders it.
- **Has a face.** Her face in the orb is a fitted 3D head: it mouths her words
  as she speaks, blinks, wears the call's mood, and looks at you. Radius, Jeff's
  Inception, Codex Altman Free, The Octocat, SpaceX Free, Carlton Free, Maria
  (Jensen's Girlfriend) and Solar SIFTA Free have their own fitted heads the
  same way (`/alice-head` preview; fitted from `tools/alice-head`).
- **Writes code.** Persistent allowlisted shell, fuzzy edit ladder,
  read-before-edit guard, completeness tripwire — and she proves it works
  before claiming done.

## Computer Use

Double-tap **Control** anywhere and Computer Use opens: a hands-free voice mode
that acts on the computer in front of you, not inside one window. It opens
apps, clicks, types, scrolls, reads the screen, runs commands, draws on the
screen (rings, labels, arrows, scores), and can keep a task ticking (a clock's
seconds hand) until stopped. It asks once for permission to act, then asks
again, by name, before something that cannot be taken back: sending, paying,
deleting.

With **Live stream** on, the screen is sampled a few times a second into a
bounded in-memory buffer, so a look or the state after an action needs no fresh
capture. Frames are never written to disk. Files the assistant makes for you
land in your own folder, browsed by the **Files** tile: folders, open,
download, delete.

Everything outside "your AI" runs locally: voice, vision preprocessing,
memory, tools. Keys are encrypted in `~/.openlive`; only what you send to your
chosen model leaves the machine. See [docs/PRIVACY.md](docs/PRIVACY.md).

## Bots

A bot is a saved teammate: a character with a job, a working folder, a brain
and a way to be reached. It runs by hand, on a schedule (once, every N
minutes, daily, weekdays) or by webhook; every run is an ordinary conversation
that lands in History, with its own git worktree when it is a coding bot.
Approval can be automatic or ask-first, and each bot keeps a dated memory of
what it did. See [docs/BOTS.md](docs/BOTS.md).

## How it is built

```
mic ─▶ VAD ─▶ STT ─▶ end-of-turn ─▶ your AI ─▶ TTS ─▶ speaker
                 ▲                  (BYO model or
        camera / screen ───────────  coding agent via ACP)
```

Turns go over a warm local WebSocket to the agent server, which either streams
a provider reply or drives a coding agent's ACP adapter as a child process.
`packages/harness` holds provider-neutral adapters, `packages/shared` the wire
contract, `packages/db` the store under `~/.openlive`.

### The Rust organs

TypeScript stays where it still wins; a piece moves to Rust only when the
measurement says it does ([docs/RUST_PORT.md](docs/RUST_PORT.md)).
`addon` builds with `pnpm native:build`. `wired` means the app calls it when
present and falls back quietly when not; `built, unwired` compiles and has
tests but no app path reaches it yet.

| Crate | Status | What it does |
|---|---|---|
| `alice-vision` | wired | image routing: decode, downscale, EXIF strip, OCR, blind fallback |
| `alice-mirage` | addon | 51M-param second reading via Cactus (dlopen, no Python) |
| `alice-bus` | wired | local Unix-socket JSON spine — every organ sees the same now |
| `alice-say` | addon | reply-path guards: speech acts, reactions, ReplyGuard |
| `alice-harness` | wired | prompt profiles, output gate, world snapshot, grader |
| `alice-shell` | wired | one zsh per session: allowlist, persistent cwd, receipts |
| `alice-actions` | wired | confined file ops, allowlisted commands, skill loading |
| `alice-memory` | built, unwired | hash-chained memory ledger with semantic recall |
| `alice-play` | built, unwired | palette-driven play reflex, no model in keypress path |
| `alice-governor` | built, unwired | fail-closed mutation governor (Ed25519 allowlist) |
| `alice-evals` | tooling | pure compute cores of the eval tools |
| `ol-dsp` | tooling | measured WASM proof for the speechStats audio kernel |
| `ol-input` | addon | global key, typing, accessibility, screenshot, OCR, pointer/keyboard |
| `openlive-cu` | addon | computer-use helper on its own socket, own OS grants |
| `alice-web` | separate | static front door and finance desk for stigmergicoin.com |

## Get started

```bash
pnpm install
pnpm native:build     # ol-input, openlive-cu, alice-say, alice-mirage
pnpm desktop:dev      # web + agent servers, then the app window
pnpm dev              # or browser at localhost:3000
```

The first call asks before downloading voice models from Hugging Face (with
size), then caches them. Paste a model key, or pick the agent you already use
(Settings → Inference Providers), and start a call. Verify with `pnpm test` and
`pnpm typecheck`.

## Repo layout

```
apps/desktop     Electron shell: servers, media permissions, window, tray
apps/web         Next.js UI, on-device voice engine, /api routes
services/agent   Hono + ws: /live socket, ACP driver, voice cloning, provider turns
packages/        shared contracts, harness adapters, db store
native/          the Rust organs
tools/           evals behind the root scripts; alice-head fits her 3D face
docs/            ARCHITECTURE, BOTS, CHAT, DESIGN, PRIVACY, TELEMETRY, RUST_PORT
```

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

[MIT](LICENSE). Use it, change it, ship it, and keep the [NOTICE](NOTICE)
with it. Bundled libraries are listed in each installer's
`THIRD_PARTY_LICENSES.txt`; adapted code is credited in
[THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
