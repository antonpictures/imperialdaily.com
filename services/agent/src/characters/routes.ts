import { Hono } from "hono";
import { listVoiceProfiles } from "@companion/db";
import { lineHasBrain } from "@companion/shared";
import { characterById, characterCards, charactersEnabled, writeCharacter } from "./catalog.js";
import { servedCard } from "./participants.js";
import { callLines, characterSpeedFor, characterVoiceFor, clonedVoicesEnabled, hostedBrains } from "../providers.js";
import { isHostedProfile } from "../capabilities/groups.js";

// The bundled cast over REST, behind the agent's shared-secret gate like
// /skills. The list carries no bodies (the picker needs names and desks);
// one card by id carries the behavior body too.

export const characterRoutes = new Hono();

const wire = (c: ReturnType<typeof characterCards>[number], withBody = false) => {
  // On the website the owner's map may give a character its own face and voice
  // (Settings → Website): those win over the card's, for visitors only.
  const over = isHostedProfile() ? hostedBrains()[c.id] : undefined;
  const portrait = over?.portrait || c.portrait;
  const assigned = characterVoiceFor(c.id);
  const speed = characterSpeedFor(c.id);
  // A clone is opt-in (Settings → Audio): with it off the card's stock voice
  // speaks, and neither the assignment nor the website's override may sneak
  // a slow clone back in.
  const cloned = clonedVoicesEnabled();
  const overVoice = cloned ? over?.ttsVoice : undefined;
  const ttsVoice = assigned || overVoice || c.ttsVoice;
  const ttsEngine = assigned ? "clone" : overVoice ? "clone" : cloned ? c.ttsEngine : undefined;
  const ttsMode = over?.ttsMode || c.ttsMode;
  return ({
  id: c.id,
  // The website name: the owner's map may rename a character for visitors
  // (e.g. "OC Cleopatra Free"); the app always reads the card's own name.
  name: over?.label || c.name,
  ...(c.aliases?.length ? { aliases: c.aliases } : {}),
  description: c.description,
  desk: c.desk,
  voice: c.voice,
  ttsVoice,
  ...(ttsEngine ? { ttsEngine } : {}),
  ...(ttsMode ? { ttsMode } : {}),
  ...(speed ? { ttsSpeed: speed } : {}),
  greeting: c.greeting,
  ...(portrait ? { portrait } : {}),
  ...(c.portraits?.length && !over?.portrait ? { portraits: c.portraits } : {}),
  ...(c.thinkingPortrait ? { thinkingPortrait: c.thinkingPortrait } : {}),
  ...(c.brainProvider ? { brainProvider: c.brainProvider } : {}),
  ...(c.brainModel ? { brainModel: c.brainModel } : {}),
  ...(c.agentModel ? { agentModel: c.agentModel } : {}),
  ...(c.credit ? { credit: c.credit } : {}),
  ...(withBody ? { body: c.body } : {}),
  });
};

characterRoutes.get("/", (c) =>
  c.json({
    enabled: charactersEnabled(),
    characters: charactersEnabled() ? characterCards().map((card) => wire(servedCard(card))) : [],
    // The call lines this deployment offers: each is one inference channel for
    // a whole call. hasBrain = a provider answers it directly (a CLI line is
    // answered by its bound agent instead). A named provider with a blank model
    // still counts: "the provider's own default" is a brain, not an agent.
    lines: callLines().map((l) => ({ id: l.id, name: l.name, operator: l.operator, hasBrain: lineHasBrain(l), provider: l.provider, model: l.model })),
  }),
);

characterRoutes.get("/:id", (c) => {
  if (!charactersEnabled()) return c.json({ error: "characters are off" }, 404);
  const card = characterById(c.req.param("id"));
  return card ? c.json({ character: wire(servedCard(card), true) }) : c.json({ error: "not found" }, 404);
});

// Admin: create a character. The owner of this machine is the admin — there is
// one owner per install, so there is no role to check; the shared-secret gate on
// the whole surface is what keeps it theirs. Writes one card folder, the same
// shape as a bundled character, and the cast list picks it up at once.
characterRoutes.post("/", async (c) => {
  if (!charactersEnabled()) return c.json({ error: "characters are off" }, 400);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const str = (k: string) => (typeof body?.[k] === "string" ? (body[k] as string).trim() : "");
  const id = str("id").toLowerCase();
  const name = str("name").slice(0, 60);
  const desk = str("desk").slice(0, 40) || "Desk";
  const behavior = str("body").slice(0, 8000);
  if (!id) return c.json({ error: "an id is required (lowercase letters, digits, dashes)" }, 400);
  if (!name) return c.json({ error: "a name is required" }, 400);
  if (behavior.length < 40) return c.json({ error: "the character needs a behavior body (at least a sentence on who they are)" }, 400);
  try {
    const ttsVoice = str("ttsVoice").slice(0, 80);
    // A cloned voice profile names its own engine: the reply routes to it, so
    // the person does not have to know that "clone" is the word.
    const isClone = !!ttsVoice && listVoiceProfiles().some((p) => p.id === ttsVoice);
    const card = writeCharacter(id, {
      name, desk, body: behavior,
      description: str("description").slice(0, 240),
      voice: str("voice").slice(0, 240),
      greeting: str("greeting").slice(0, 240),
      ...(ttsVoice && { ttsVoice }),
      ...(ttsVoice && (isClone || str("ttsEngine")) && { ttsEngine: isClone ? "clone" : str("ttsEngine") }),
      ...(str("portrait") && { portrait: str("portrait") }),
      ...(str("brainProvider") && { brainProvider: str("brainProvider").slice(0, 80) }),
      ...(str("brainModel") && { brainModel: str("brainModel").slice(0, 120) }),
      ...(str("credit") && { credit: str("credit").slice(0, 240) }),
    });
    return c.json({ character: wire(card, true) }, 201);
  } catch (e) {
    return c.json({ error: String((e as Error)?.message ?? e) }, 400);
  }
});
