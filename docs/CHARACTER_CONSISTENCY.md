# Character consistency across models

A character card is only a *request*. What actually comes out of a call depends
on the inference stack answering it. This note records the factors, what the app
now does about them, and the exact steps to verify a change.

## Why the same character behaves differently on different inference

- **Model size / capability** — tiny models (4B-class) fall back to generic
  assistant priors ("I'm just a computer"), lose persona nuance, echo history.
- **Context window** — a 4096-token loaded window forces compact mode and can
  drop the full prompt, memory, cast roster and tool schemas. Larger windows
  keep the full prompt.
- **Reasoning mode / effort** — thinking models pause (stall cues), can return
  reasoning-only text with no spoken reply, or leak reasoning into speech.
- **Speed / latency** — slow time-to-first-token feels like a different
  personality: cues fire, turns get cut, replies truncate.
- **Sampling** — temperature/top-p/repetition penalty change tone and loops.
- **Provider / protocol** — system-prompt handling, safety refusals ("As an
  AI…"), tool-call format, streaming chunking, vision support and quantization
  all differ by provider/model.
- **Prompt shape** — full vs compact prompt, persona placement, roster/memory
  size and language suffix. Small models weight the end of the prompt most.
- **Voice routing** — a correct reply still feels wrong if the thinking cue or
  first audio borrows the previous speaker's voice or a global clone.

## What the app now does deterministically

1. **Compact persona** (`compactPersonaLayer`) rides the compact prompt when a
   small window forces it: served name, aliases, voice, card body, cast roster,
   "never say you're a model/AI/just a computer", "never deny being X".
2. **Host persona** (`hostPersonaLayer`) and guest persona (`personaLayer`) carry
   aliases and the same anti-disclaimer rule in the full prompt.
3. **Bound agents** (`boundPersonaNote` + `boundCastNote`) get their character
   name, aliases, short card and anti-disclaimer rule with every turn.
4. **Identity in code** — "who are you", alias challenges ("you're not actually
   Elon Musk") and bare alias calls ("Elon") answer from the served card, no
   model guesswork.
5. **Reply guard** (TS + Rust `alice-say`) drops identity disclaimers anywhere
   in a reply and collapses back-to-back repeated sentences (even without a
   space after the period).
6. **Voice routing** — the client picks the addressed on-call cast member's card
   voice (aliases included) or the bound agent's card voice before the thinking
   cue; the server sends `speaker_changed` for bound-agent turns too; `/api/characters`
   exposes `aliases`.
7. **Small-window notice** — the agent logs compact mode and sends a one-time
   status toast: `Small context window (N tokens): using compact mode…`.
   Settings → Models also warns when Ollama is selected.
8. **Consistency tests** — `services/agent/src/characters/consistency.test.ts`
   checks every bundled card through compact persona, bound persona and guard.

## Exact steps to apply and verify

The agent service does not hot-reload server code.

1. Stop the running dev stack (the terminal running `pnpm desktop:dev` or
   `pnpm dev`): press `Ctrl+C` in that terminal. If ports are stuck:
   `pnpm stop`.
2. Start it again:
   - Desktop/Electron: `pnpm desktop:dev`
   - Web + agent only: `pnpm dev`
3. Refresh the Electron window or browser tab (Cmd+R), then hang up and rejoin
   the live call so `/api/characters` and the voice routing reload.
4. Check the brain the call is actually using:
   - In the call top bar, read the model/provider.
   - Settings → Models → Default (live model) and Settings → Models → Cast
     (call lines). If Ollama is selected, read the new warning.
   - In a terminal run `ollama ps`: the `CONTEXT` column must be at least
     `16384` (ideally 32768+). If a model loads at `4096`, recreate it:
     ```sh
     cat > /tmp/Modelfile <<'EOF'
     FROM nemotron-3.5-bolt:e4b
     PARAMETER num_ctx 16384
     EOF
     ollama create nemotron-3.5-bolt-16k -f /tmp/Modelfile
     ```
     Then pick `nemotron-3.5-bolt-16k` in Settings.
   - Keep Reasoning effort on `auto` or `low` for voice calls unless you need
     deep thinking.
5. Test in the call:
   - Say **"Elon"** → SpaceX Free answers as SpaceX Free ("Yeah — SpaceX Free
     here.").
   - Say **"You're not actually Elon Musk"** → "I'm SpaceX Free — not Elon."
   - Say **"Hey Octocat"** → female Octocat voice and The Octocat Free persona,
     no male cue.
   - Say **"Who are you?"** → identity answered from the card.
6. If you hear the small-context toast or see
   `context: window N too small` in `data/logs/agent.log`, switch that line to a
   larger-context model (or the recreated `num_ctx` model). Full prompt needs
   roughly 25k tokens of context to keep everything.
7. Optional checks:
   ```sh
   pnpm --filter @companion/agent typecheck
   pnpm --filter @companion/web typecheck
   pnpm --filter @companion/agent exec vitest run \
     src/characters/consistency.test.ts src/live/replyGuards.test.ts \
     src/live/aliceSayParity.test.ts
   pnpm --filter @companion/agent exec vitest run src/live/turn-runner.test.ts \
     -t "alias challenge|tiny-window compact|identity question"
   ```
   Known pre-existing unrelated failures: Hindi golden date in
   `packages/shared/src/speech/normalize.test.ts`, `packages/shared` telemetry
   schema typecheck, some cast/flow tests affected by unrelated uncommitted
   character state, and the prompt-budget length test.
