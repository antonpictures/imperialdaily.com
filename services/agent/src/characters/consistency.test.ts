// Character consistency across inference paths. A card is only a request: a
// tiny local model in compact mode and a bound coding agent both lost the
// character card and answered "I'm just a computer". These assertions cover
// the deterministic layers every model receives (compact persona, bound-agent
// persona, reply guard) for every bundled character.
import { describe, expect, it } from "vitest";
import { characterCards } from "./catalog.js";
import { boundPersonaNote, characterAliases, compactPersonaLayer, servedCard } from "./participants.js";
import { ReplyGuard } from "../live/replyGuards.js";

const DISCLAIMER_RULE = "Never say you are a model, an AI, or just a computer";

describe("character identity survives every inference path", () => {
  const cards = characterCards().map(servedCard);

  it("every card keeps its name, aliases and anti-disclaimer rule in compact and bound prompts", () => {
    for (const card of cards) {
      const compact = compactPersonaLayer(card.id, [card], card.name, card.id);
      expect(compact, card.id).toContain(card.name);
      expect(compact, card.id).toContain(DISCLAIMER_RULE);
      for (const alias of characterAliases(card)) expect(compact, `${card.id}:${alias}`).toContain(alias);

      const bound = boundPersonaNote(card);
      expect(bound, card.id).toContain(card.name);
      expect(bound, card.id).toContain(DISCLAIMER_RULE);
    }
  });

  it("the reply guard drops an identity disclaimer for every speaker", () => {
    for (const card of cards) {
      const g = new ReplyGuard({ openers: [], userText: "who are you?", speakerName: card.name });
      const said = g.push(`I'm just a computer trying to be helpful. I'm ${card.name}.`) + g.endStep();
      expect(said, card.id).not.toMatch(/just a computer/i);
      expect(said, card.id).toContain(card.name);
    }
  });
});
