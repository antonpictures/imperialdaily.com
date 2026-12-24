import { describe, expect, it } from "vitest";
import type { CharacterCard } from "./catalog.js";
import { characterCards, hasOwnBrain, isAgentCard, isInviteableCard } from "./catalog.js";
import { boundCastNote, boundPersonaNote, castNote, characterAliases, compactPersonaLayer, findCharacter, HOST_ID, mentionedSpeaker, newcomerGreeting, personaLayer, pickSpeaker, servedName } from "./participants.js";

const card = (id: string, name: string, desk = "Desk", body = ""): CharacterCard => ({
  id, name, description: "", desk, voice: "", ttsVoice: "", greeting: "", body,
});

const cast = [card(HOST_ID, "Alice", "Editor-in-chief"), card("nicole", "Nicole", "Research", "Check facts."), card("adam", "Adam", "Markets", "Report the tape.")];

describe("pickSpeaker", () => {
  it("a name at the start wins", () => {
    expect(pickSpeaker("Nicole, check that number.", cast, HOST_ID, "Alice")).toBe("nicole");
  });

  it("a name anywhere wins over the sticky addressee", () => {
    expect(pickSpeaker("what do you make of that, Adam?", cast, "nicole", "Alice")).toBe("adam");
  });

  it("earliest mention wins when two are named", () => {
    expect(pickSpeaker("Adam, ask Nicole later", cast, HOST_ID, "Alice")).toBe("adam");
    expect(pickSpeaker("ask Nicole, then Adam", cast, HOST_ID, "Alice")).toBe("nicole");
  });

  it("mentionedSpeaker names only who was actually addressed (the bound-agent route)", () => {
    expect(mentionedSpeaker("Nicole, check that number.", cast, "Alice")).toBe("nicole");
    expect(mentionedSpeaker("Alice, what time is it?", cast, "Alice")).toBe(HOST_ID);
    expect(mentionedSpeaker("Nora, your call", cast, "Nora")).toBe(HOST_ID);
    expect(mentionedSpeaker("Nikole, your take?", cast, "Alice")).toBe("nicole"); // fuzzy-heard
    expect(mentionedSpeaker("and what about the second one?", cast, "Alice")).toBeUndefined();
    expect(mentionedSpeaker("Flicks, your take?", cast, "Alice")).toBeUndefined();
  });

  it("unnamed turns stay with the sticky speaker", () => {
    expect(pickSpeaker("and what about the second one?", cast, "nicole", "Alice")).toBe("nicole");
    expect(pickSpeaker("hello?", cast, HOST_ID, "Alice")).toBe(HOST_ID);
  });

  it("a name not on the call never takes the floor", () => {
    expect(pickSpeaker("Flicks, your take?", cast, HOST_ID, "Alice")).toBe(HOST_ID);
    expect(pickSpeaker("Flicks, your take?", cast.slice(0, 2), "nicole", "Alice")).toBe("nicole");
  });

  it("word boundaries: a name inside another word does not match", () => {
    expect(pickSpeaker("that would be clever of you", cast, HOST_ID, "Alice")).toBe(HOST_ID);
    expect(pickSpeaker("ask adam about it", cast, HOST_ID, "Alice")).toBe("adam");
  });

  it("the host answers to her renamed display name", () => {
    expect(pickSpeaker("Nora, your call", cast, "nicole", "Nora")).toBe(HOST_ID);
    expect(pickSpeaker("Alice, your call", cast, "nicole", "Nora")).toBe(HOST_ID);
  });

  it("a line's long display name answers to its first word", () => {
    const line = [card("provider-inception", "Jeff's Inception Free"), card("radius", "Radius")];
    expect(pickSpeaker("What do you think, Jeff?", line, "radius", "Jeff's Inception Free", "provider-inception")).toBe("provider-inception");
    expect(pickSpeaker("Jeff, I was asking you.", line, "radius", "Jeff's Inception Free", "provider-inception")).toBe("provider-inception");
    expect(mentionedSpeaker("Jeff talk to me", line, "Jeff's Inception Free", "provider-inception")).toBe("provider-inception");
    expect(pickSpeaker("Solar, your take?", [card("hermes", "Solar SIFTA Free"), card("radius", "Radius")], "radius", "Solar SIFTA Free", "hermes")).toBe("hermes");
    expect(pickSpeaker("Cleopatra, what now?", [card("opencode", "Cleopatra starring Tiffany Rothman"), card("radius", "Radius")], "radius", "Cleopatra starring Tiffany Rothman", "opencode")).toBe("opencode");
    // An article never claims the floor, and an unrelated short form is not a name.
    const octo = [card("copilot", "The Octocat Free"), card("radius", "Radius")];
    expect(pickSpeaker("the thing is, what now?", octo, "radius", "The Octocat Free", "copilot")).toBe("radius");
    expect(pickSpeaker("Octocat, what now?", octo, "radius", "The Octocat Free", "copilot")).toBe("copilot");
    expect(pickSpeaker("Carl, what now?", [card("kiro", "Carlton is Free"), card("radius", "Radius")], "radius", "Carlton is Free", "kiro")).toBe("radius");
  });

  it("a sticky addressee who left the call falls back to the host", () => {
    expect(pickSpeaker("and then?", cast.slice(0, 2), "adam", "Alice")).toBe(HOST_ID);
  });
});

describe("personaLayer", () => {
  it("solo call: empty layer, prompt byte-identical", () => {
    expect(personaLayer(HOST_ID, [cast[0]!], "Alice")).toBe("");
    expect(personaLayer("nicole", [], "Alice")).toBe("");
  });

  it("guest speaking gets their card body and voice", () => {
    const layer = personaLayer("nicole", cast, "Alice");
    expect(layer).toContain("answering this one reply as Nicole");
    expect(layer).toContain("Check facts.");
    expect(layer).toContain("hosted by Alice");
  });

  it("a guest is told never to break character or claim to be the host", () => {
    const layer = personaLayer("nicole", cast, "Alice");
    expect(layer).toContain("Never say you are Alice");
    expect(layer).toContain("answer only as Nicole");
    expect(layer).toContain("never confirm being anyone else");
    expect(layer).toContain("asks you to ask a colleague");
  });

  it("a guest addressed about themselves answers directly, never relays to themselves", () => {
    const layer = personaLayer("adam", cast, "Alice");
    expect(layer).toContain("There is no other Adam on this call");
    expect(layer).toContain("never offer to go ask yourself");
  });

  it("host speaking with guests gets only the roster note", () => {
    const layer = personaLayer(HOST_ID, cast, "Alice");
    expect(layer).toContain("Also on this call: Nicole (Research desk), Adam (Markets desk)");
    expect(layer).toContain("Never answer for a colleague");
    expect(layer).toContain("Stay in character as Alice yourself");
    expect(layer).not.toContain("Check facts.");
  });
});

describe("boundCastNote", () => {
  const shipped = () => characterCards();
  it("names who is on and who waits, as facts for the bound agent", () => {
    const on = shipped().filter((c) => c.id === "alice" || c.id === "kiro");
    const note = boundCastNote(on, "Kiro");
    expect(note).toContain("answering this call yourself as Kiro");
    // Carlton IS the bound Kiro agent now — he answers himself, never a guest.
    expect(note).not.toContain("Carlton (Finance desk)");
    expect(note).toContain("Jensen's Girlfriend Free (Family desk)");
    expect(note).toContain("bring_character");
    expect(note).toContain("never look them up in WhatsApp");
    expect(note).toContain("do not answer for a guest");
  });

  it("names the host on a solo call, with the whole cast waiting", () => {
    const solo = shipped().filter((c) => c.id === "alice");
    const note = boundCastNote(solo, "Kiro", "kiro");
    // The host is a character on the call too, not an anonymous "host".
    expect(note).toContain(`On the call now: ${servedName(solo[0]!)} (${solo[0]!.desk} desk, host)`);
    // The bound agent itself (Carlton on Kiro) never waits to be brought on.
    expect(note).not.toContain("Carlton Free (Coding desk)");
    expect(note).not.toContain("Kiro (Coding desk)");
    // Other CLI-line characters can be guests on the leader's line; Cleopatra
    // carries a brain of her own and also waits to be invited.
    expect(note).toContain("Cleopatra OC Free (Coding desk)");
    expect(note).toContain("SpaceX Free (Coding desk)");
  });

  it("sees the host character when another line leads (Codex hosting)", () => {
    const codex = shipped().find((c) => c.id === "codex")!;
    const note = boundCastNote([codex], "OpenCode", "opencode", "codex");
    expect(note).toContain(`${servedName(codex)} (Coding desk, host)`);
    expect(note).not.toContain("Nobody is on the call");
  });

  it("never asks the agent to be the host or a guest", () => {
    const note = boundCastNote(shipped(), "Kiro");
    expect(note).not.toContain("You are Alice");
    expect(note).not.toContain("answering this one reply as");
  });

  it("carries the bound character's aliases and anti-disclaimer rule", () => {
    const note = boundCastNote([], "The Octocat Free", "copilot", "copilot", ["Octocat", "GitHub", "Copilot"]);
    expect(note).toContain("answering this call yourself as The Octocat Free (also answers to Octocat, GitHub, Copilot)");
    expect(note).toContain("never say you are a model, an AI, or just a computer");
  });
});

describe("boundPersonaNote", () => {
  it("gives a bound agent its character card in a short block", () => {
    const octo = characterCards().find((c) => c.id === "copilot")!;
    const note = boundPersonaNote(octo);
    expect(note).toContain(servedName(octo));
    expect(note).toContain("Never say you are a model, an AI, or just a computer");
    expect(note).toContain("Octocat");
  });
});

describe("characterAliases", () => {
  it("collects card aliases and the short form of the name", () => {
    expect(characterAliases({ name: "The Octocat Free", aliases: ["Octocat", "GitHub"] })).toEqual(["Octocat", "GitHub"]);
    expect(characterAliases({ name: "SpaceX Free", aliases: ["Elon"] })).toContain("Elon");
  });
});

describe("bundled cast", () => {
  it("ships Alice, Codex, GitHub, Auto, Hermes, Carlton (Kiro), Maria, OpenCode, and Radius with bodies", () => {
    const cards = characterCards();
    expect(cards.map((c) => c.id)).toEqual(["alice", "codex", "copilot", "cursor", "hermes", "kiro", "mandela", "maria", "opencode", "radius"]);
    for (const c of cards) {
      expect(c.name, c.id).toBeTruthy();
      expect(c.body.length, c.id).toBeGreaterThan(40);
    }
  });

  it("OpenCode is an agent card with her own brain: Cleopatra's face, Emma's voice, Iceman", () => {
    const oc = characterCards().find((c) => c.id === "opencode")!;
    expect(oc.name).toBe("OpenCode Cleopatra Free");
    expect(oc.ttsVoice).toBe("bf_emma"); // British, poised: the stock voice
    expect(oc.ttsEngine).toBeUndefined(); // a clone only when cloned voices are on
    expect(oc.portraits).toEqual([
      "/portraits/opencode-1.png",
      "/portraits/opencode-2.png",
      "/portraits/opencode-3.png",
      "/portraits/opencode-4.png",
    ]);
    expect(oc.thinkingPortrait).toBe("/portraits/opencode-thinking.gif");
    expect(isAgentCard("opencode")).toBe(true);
    // Her own brain makes her inviteable as a character, with credit named.
    expect(oc.brainProvider).toBe("opencode-go");
    // No hardcoded model id: the provider's live default answers when unset.
    expect(oc.brainModel).toBeUndefined();
    expect(oc.credit).toContain("Tiffany Rothman");
    expect(hasOwnBrain(oc)).toBe(true);
    expect(isInviteableCard(oc)).toBe(true);
    // On a solo call she waits in the cast note; bound, she never does.
    const solo = characterCards().filter((c) => c.id === "alice");
    expect(castNote(true, solo)).toContain("Cleopatra OC Free (Coding desk)");
    expect(boundCastNote(solo, "OpenCode", "opencode")).not.toContain("Cleopatra OC Free (Coding desk)");
  });

  it("Carlton is the Kiro agent card: Carlton's face and voice, never a guest", () => {
    const kiro = characterCards().find((c) => c.id === "kiro")!;
    expect(kiro.name).toBe("Carlton Free");
    expect(kiro.ttsVoice).toBe("am_michael"); // warm male: the stock voice
    expect(kiro.ttsEngine).toBeUndefined(); // his clone lives in characterVoices
    expect(kiro.portrait).toBe("/portraits/carlton.png");
    expect(kiro.portraits).toEqual([
      "/portraits/carlton-1.jpeg",
      "/portraits/carlton-2.jpeg",
      "/portraits/carlton-3.jpeg",
      "/portraits/carlton-4.jpeg",
    ]);
    expect(isAgentCard("kiro")).toBe(true);
    expect(hasOwnBrain(kiro)).toBe(false); // no brain of his own yet
    // Every character can be brought on as a guest on the leader's line; the
    // actively bound CLI agent is excluded by the roster callers, not the card.
    expect(isInviteableCard(kiro)).toBe(true);
    expect(isAgentCard("alice")).toBe(false);
    // Alice herself is inviteable: added onto another lead's line she answers
    // in her own voice on that line's inference, like any guest.
    expect(isInviteableCard(characterCards().find((c) => c.id === "alice")!)).toBe(true);
    // Alice keeps her own fixed female voice like every other card — never the
    // caller's global speaking voice.
    const alice = characterCards().find((c) => c.id === "alice")!;
    expect(alice.name).toBe("Alice");
    expect(alice.ttsVoice).toBe("af_heart");
    expect(alice.voice).toContain("female");
    // Nelson Mandela is a separate character with his own archive folder.
    const mandela = characterCards().find((c) => c.id === "mandela")!;
    expect(mandela.name).toBe("Nelson Mandela");
    expect(mandela.folder).toContain("Mandela Effect App");
    expect(mandela.tools).toEqual(["files", "find", "web", "computer"]);
    expect(isAgentCard("maria")).toBe(false);
  });

  it("Radius is his own card: Inference desk, own face and George's cloned voice, own brain", () => {
    const radius = characterCards().find((c) => c.id === "radius")!;
    expect(radius.name).toBe("Radius");
    expect(radius.desk).toBe("Inference");
    expect(radius.ttsVoice).toBe("am_fenrir"); // clear and measured: the stock voice
    expect(radius.ttsEngine).toBeUndefined();
    expect(radius.portraits).toEqual([
      "/portraits/radius-1.png",
      "/portraits/radius-2.png",
      "/portraits/radius-3.png",
      "/portraits/radius-4.png",
    ]);
    expect(radius.thinkingPortrait).toBe("/portraits/radius-thinking.gif");
    expect(hasOwnBrain(radius)).toBe(true);
    expect(isAgentCard("radius")).toBe(false);
    expect(isInviteableCard(radius)).toBe(true);
  });

  it("GitHub is an agent card with a face and a stock voice, never a guest", () => {
    const gh = characterCards().find((c) => c.id === "copilot")!;
    expect(gh.name).toBe("The Octocat Free");
    expect(gh.ttsVoice).toBe("af_bella");
    expect(gh.ttsEngine).toBeUndefined(); // a stock voice plays in every engine
    // The clean eyes-open Octocat poses (never the SpaceX sheet or a watermarked frame).
    expect(gh.portrait).toBe("/portraits/octocat-2.png");
    expect(gh.portraits).toEqual([
      "/portraits/octocat-1.png",
      "/portraits/octocat-2.png",
      "/portraits/octocat-3.png",
      "/portraits/octocat-4.png",
    ]);
    expect(gh.thinkingPortrait).toBe("/portraits/octocat-thinking.gif");
    expect(isAgentCard("copilot")).toBe(true);
    expect(isInviteableCard(gh)).toBe(true); // a guest on the leader's line
  });
});

describe("findCharacter", () => {
  it("matches ids, names, and loose first names", () => {
    expect(findCharacter(cast, "nicole")?.id).toBe("nicole");
    expect(findCharacter(cast, "Adam")?.id).toBe("adam");
    expect(findCharacter(cast, "Carl")?.id).toBeUndefined(); // not on this table's cast
    const full = [...cast, card("carlton", "Carlton", "Technology")];
    expect(findCharacter(full, "Carl")?.id).toBe("carlton");
    expect(findCharacter(full, "carlton")?.id).toBe("carlton");
    expect(findCharacter(full, "CARLTON")?.id).toBe("carlton");
  });

  it("says nothing for blanks and strangers", () => {
    expect(findCharacter(cast, "")).toBeUndefined();
    expect(findCharacter(cast, "  ")).toBeUndefined();
    expect(findCharacter(cast, "Flicks")).toBeUndefined();
  });
});

describe("compactPersonaLayer", () => {
  it("keeps the speaker's name, aliases and card identity in a tiny window", () => {
    const spacex = { ...card("cursor", "SpaceX Free", "Coding", "You are SpaceX Free. If someone calls you Elon, answer plainly that you are SpaceX Free."), aliases: ["Elon", "Elon Musk"] };
    const octo = card("copilot", "The Octocat Free", "Coding", "You are The Octocat Free.");
    const layer = compactPersonaLayer("cursor", [spacex, octo], "SpaceX Free", "cursor");
    expect(layer).toContain("You are SpaceX Free, the Coding desk");
    expect(layer).toContain("Also answers to: Elon, Elon Musk, SpaceX");
    expect(layer).toContain("If someone calls you Elon, answer plainly that you are SpaceX Free.");
    expect(layer).toContain("Others on the call: The Octocat Free (Coding desk)");
    expect(layer).toContain("Never say you are a model, an AI, or just a computer");
    expect(layer).not.toContain("just a computer trying");
  });

  it("still gives the host an identity on a solo call", () => {
    const alice = card("alice", "Alice", "Editor-in-chief", "You are Alice.");
    const layer = compactPersonaLayer("alice", [alice], "Alice", "alice");
    expect(layer).toContain("You are Alice, the Editor-in-chief desk, hosting this call.");
    expect(layer).toContain("You are Alice.");
  });
});

describe("personaLayer memory", () => {
  it("a guest carries their own memory into the prompt; the host and solo calls do not", () => {
    const layer = personaLayer("nicole", cast, "Alice", "- The owner asked about the port.");
    expect(layer).toContain("What you remember from earlier calls");
    expect(layer).toContain("- The owner asked about the port.");
    expect(personaLayer("nicole", cast, "Alice", "")).not.toContain("What you remember");
    expect(personaLayer(HOST_ID, cast, "Alice", "- something")).not.toContain("What you remember");
  });
});

describe("heard names (speech to text)", () => {
  it("finds Carlton through the ways his name arrived mangled", async () => {
    const { findCharacter } = await import("./participants.ts");
    const full = [...cast, card("carlton", "Carlton", "Finance")];
    for (const heard of ["Corouton", "Carleton", "Calton", "Colton", "Carl Stone", "carlton", "CARLTON"]) {
      expect(findCharacter(full, heard)?.id, heard).toBe("carlton");
    }
    expect(findCharacter(full, "Flicks")).toBeUndefined();
    expect(findCharacter(full, "Al")).toBeUndefined();
  });

  it("aliases route to their character: Sam -> Codex, Tiffany/Cleopatra -> OpenCode", async () => {
    const { pickSpeaker, mentionedSpeaker } = await import("./participants.ts");
    const all = characterCards();
    const radius = all.find((c) => c.id === "radius")!;
    const codex = all.find((c) => c.id === "codex")!;
    const opencode = all.find((c) => c.id === "opencode")!;
    expect(mentionedSpeaker("Sam, how much is your company valued at?", [radius, codex], "Codex Altman Free", "codex")).toBe("codex");
    expect(pickSpeaker("Sam, how much is your company valued at?", [radius, codex], "radius", "Codex Altman Free", "codex")).toBe("codex");
    // The distinctive half of a two-word name reaches him too ("Altman").
    expect(mentionedSpeaker("Altman, what do you think?", [radius, codex], "Codex Altman Free", "codex")).toBe("codex");
    expect(mentionedSpeaker("Tiffany, what's your next film?", [radius, opencode], "Radius", "radius")).toBe("opencode");
  });

  it("the floor follows a heard name to its guest", async () => {
    const { pickSpeaker } = await import("./participants.ts");
    const full = [...cast, card("carlton", "Carlton", "Finance")];
    expect(pickSpeaker("Corouton, what is the price of Bitcoin?", full, HOST_ID, "Alice")).toBe("carlton");
    expect(pickSpeaker("today.", full, "carlton", "Alice")).toBe("carlton"); // sticky holds
  });

  it("ordinary words never hijack the floor as a fuzzy name ('alone' is not Alice)", async () => {
    const { addressedGuest, mentionedSpeaker, pickSpeaker } = await import("./participants.ts");
    expect(mentionedSpeaker("I'm alone here.", cast, "Alice")).toBeUndefined();
    expect(pickSpeaker("I'm alone here.", cast, HOST_ID, "Alice")).toBe(HOST_ID);
    expect(addressedGuest(cast, [HOST_ID], "I'm alone here.")).toBeUndefined();
    // On SpaceX Free's line, "Elon are you there?" stays with the host.
    const spacex = [card("cursor", "SpaceX Free", "Coding")];
    expect(pickSpeaker("Elon are you there?", spacex, "cursor", "SpaceX Free", "cursor")).toBe("cursor");
    expect(mentionedSpeaker("I'm alone here.", spacex, "SpaceX Free", "cursor")).toBeUndefined();
  });

  it("an addressed off-call guest is found; a passing mention is not an address", async () => {
    const { addressedGuest } = await import("./participants.ts");
    const full = [...cast, card("carlton", "Carlton", "Finance")];
    expect(addressedGuest(full, [HOST_ID], "Corouton, what is the price of Bitcoin?")?.id).toBe("carlton");
    expect(addressedGuest(full, [HOST_ID], "bring Carlton on")?.id).toBe("carlton");
    expect(addressedGuest(full, [HOST_ID, "carlton"], "Carlton, what is the price?")).toBeUndefined();
    expect(addressedGuest(full, [HOST_ID], "I was telling Alice about Carlton yesterday")).toBeUndefined();
    expect(addressedGuest(full, [HOST_ID], "I'm alone here.")).toBeUndefined();
    // An agent character joins only on its exact name — "open" is a verb.
    const withOc = [...full, card("opencode", "OpenCode", "Coding")];
    expect(addressedGuest(withOc, [HOST_ID], "Open the docs please.")).toBeUndefined();
    expect(addressedGuest(withOc, [HOST_ID], "OpenCode, what is the price of Bitcoin?")?.id).toBe("opencode");
  });
});

describe("newcomerGreeting", () => {
  it("greets the actual person and callers by name, never 'everyone'", () => {
    const line = newcomerGreeting("Jensen's Girlfriend Free", ["George Anton"], false, false);
    expect(line).toContain("greeting George Anton by name");
    expect(line).not.toMatch(/greeting everyone/);
    expect(line).toContain("never say \"everyone\"");
    expect(line).toContain("camera is currently off");
    expect(line).toContain("screen sharing is currently off");
  });

  it("tells the tracked camera/screen state plainly", () => {
    const line = newcomerGreeting("Alice of SIFTA Free", ["George Anton", "Jensen's Girlfriend Free"], true, false);
    expect(line).toContain("George Anton and Jensen's Girlfriend Free");
    expect(line).toContain("camera is currently on");
    expect(line).toContain("screen sharing is currently off");
  });
});
