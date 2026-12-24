"use client";

import { AgentsSettings, AgentsRecheck } from "./AgentsSettings";
import { Cast } from "./Cast";
import { Section } from "./Section";

/**
 * Settings → Cortex. The Cast lines are the only brain controls that matter in
 * a call: each line picks a character, a provider and (when the provider lists
 * them) a model. The old Default / Model cards were a second, conflicting set
 * of the same choices — the call line always won, so editing them could look
 * like it did nothing. They are gone; provider API keys live in the Cast list.
 */
export function ModelsSettings() {
  return (
    <div className="flex flex-col gap-7">
      <Cast />
      <Section id="set-agents-list" title="Coding agents">
        <div className="flex justify-end pb-2"><AgentsRecheck /></div>
        <AgentsSettings />
      </Section>
    </div>
  );
}
