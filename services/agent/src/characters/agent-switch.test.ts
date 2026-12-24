// Calling a CLI-agent character by name must switch the call to its coding
// agent (SpaceX Free → Cursor, The Octocat Free → Copilot) instead of letting
// the built-in runner answer as a guest on whatever line is set (a CLI line
// has no provider and used to fall through to the global default, local Ollama).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "ol-agent-switch-"));
process.env.OPENLIVE_HOME = dir;

const { characterCards, hasOwnBrain } = await import("./catalog.ts");
const { addressedAgent, servedCard } = await import("./participants.ts");
const { cliAgentOnlyLineFor } = await import("../providers.ts");

afterAll(() => {
  delete process.env.OPENLIVE_HOME;
  rmSync(dir, { recursive: true, force: true });
});

const cards = characterCards().map(servedCard);

test("an addressed agent character is recognised by name or alias", () => {
  expect(addressedAgent("Elon", cards)?.id).toBe("cursor");
  expect(addressedAgent("I have to talk to Elon.", cards)?.id).toBe("cursor");
  expect(addressedAgent("Hey Octocat, what do you think?", cards)?.id).toBe("copilot");
  expect(addressedAgent("switch to Cursor", cards)?.id).toBe("cursor");
  expect(addressedAgent("SpaceX Free, you there?", cards)?.id).toBe("cursor");
  expect(addressedAgent("Octocat, ask Elon later", cards)?.id).toBe("copilot");
});

test("a passing mention or a prefix hear never switches the active agent", () => {
  expect(addressedAgent("did Elon tweet about it?", cards)).toBeUndefined();
  expect(addressedAgent("how do I push this to GitHub?", cards)).toBeUndefined();
  expect(addressedAgent("what does Octocat think?", cards)).toBeUndefined();
  expect(addressedAgent("open the docs for me", cards)).toBeUndefined();
});

test("only agent cards with no own brain and no provider line require their CLI agent", () => {
  const card = (id: string) => cards.find((c) => c.id === id)!;
  expect(cliAgentOnlyLineFor("cursor", hasOwnBrain(card("cursor")))?.id).toBe("cursor");
  expect(cliAgentOnlyLineFor("copilot", hasOwnBrain(card("copilot")))?.id).toBe("copilot");
  // Cleopatra answers through her own OpenCode Go brain, so she is not CLI-only.
  expect(cliAgentOnlyLineFor("opencode", hasOwnBrain(card("opencode")))).toBeUndefined();
  // Alice's line names a provider, so it is inference, not an agent line.
  expect(cliAgentOnlyLineFor("alice", false)).toBeUndefined();
});
