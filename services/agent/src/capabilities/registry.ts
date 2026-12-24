import { ToolSet } from "./dispatch.js";
import { TEXT_TOOLS } from "./text.js";
import { bridgedOpenUrl, deviceTools } from "./device-tools.js";
import { computerTools, SUPERSEDED } from "../computer/tools.js";
import { ASSISTANT_TOOLS } from "./assistant.js";
import { FILE_TOOLS } from "./files.js";
import { ACTION_TOOLS } from "./actions.js";
import { findFilesTool } from "./find.js";
import { EDIT_TOOLS } from "./checkpoints.js";
import { VIDEO_TOOLS } from "./video.js";
import { WORKER_TOOLS } from "./web.js";
import { saveSkill } from "../skills/tools.js";
import { CONNECTOR_SETUP_TOOLS } from "../connectors/setup.js";
import { REMINDER_TOOLS } from "../reminders/tools.js";
import { PACE_TOOLS } from "./pace.js";
import { LIVE_TASK_TOOLS } from "./live-task.js";
import { JOB_TOOLS } from "./jobs.js";
import { whatsappTools } from "./whatsapp.js";
import { disabledGroups, HOSTED_ALLOWED_GROUPS, isHostedProfile } from "./groups.js";
import type { OnDemandMode } from "@companion/shared";
import { onDemandActive, onDemandMode, onDemandTools } from "./on-demand.js";
import type { DevicePort } from "./device.js";
import { computer, type ComputerPort } from "../computer/helper.js";
import type { Session, Tool } from "./types.js";
import { allowedGroupsFor } from "../characters/vault.js";

// Every tool Imperial Daily has, in one place. A mode does not own tools: a profile
// orders what a session can reach, and both loops and the MCP server serve the
// same answer, so neither mode nor brain can drift from the other.

/**
 * A source of tools for one session. Called once when the session asks, so a
 * provider may hand back tools that keep state for that session alone, as the
 * device tools keep the last screenshot's geometry.
 */
export type ToolProvider = (s: Session) => Tool[];

/** How a mode orders its tools: the names it leads with, then everything else as registered. */
export interface Ordering {
  readonly order: readonly string[];
}

/** The machine's tools: the helper's where it runs, with what only ol-input does beside them. */
function machine(s: Session): Tool[] {
  if (!s.device) return [bridgedOpenUrl];
  const pace = s.pace ? () => s.pace!.get() : undefined;
  const stream = s.stream;
  if (!s.computer) return deviceTools({ device: s.device, ...(pace && { pace }), ...(stream && { stream }) });
  return [...computerTools({ computer: s.computer, device: s.device, ...(pace && { pace }) }), ...deviceTools({ device: s.device, omit: SUPERSEDED, ...(pace && { pace }), ...(stream && { stream }) })];
}

/** Imperial Daily's own tools. The machine's are built per session: they remember the last picture they showed. */
const builtins: ToolProvider = (s) => [
  ...TEXT_TOOLS,
  ...machine(s),
  ...ASSISTANT_TOOLS,
  ...REMINDER_TOOLS,
  ...JOB_TOOLS,
  ...PACE_TOOLS,
  ...LIVE_TASK_TOOLS,
  ...whatsappTools(),
  ...FILE_TOOLS,
  ...ACTION_TOOLS,
  findFilesTool,
  ...EDIT_TOOLS,
  ...VIDEO_TOOLS,
  saveSkill,
  ...CONNECTOR_SETUP_TOOLS,
];

/**
 * Every built-in tool any session could get, for Settings to list: a session
 * with the machine and the helper, whose ports are never called because
 * nothing here runs. The research worker's tools are reached through
 * `delegate`, so they are listed beside it.
 */
export const builtinCatalog = (): Tool[] =>
  [...builtins({ device: {} as DevicePort, computer: {} as ComputerPort }), ...WORKER_TOOLS];

/**
 * The catalog's tools no session here can get, each with why: the helper's own
 * where it cannot run (what ol-input also does stays, as no session loses it).
 * O(tools).
 */
export function unavailableTools(why: string | null = computer.whyUnavailable()): Map<string, string> {
  if (!why) return new Map();
  const kept = new Set(deviceTools({ device: {} as DevicePort }).map((t) => t.name));
  return new Map(computerTools({ computer: {} as ComputerPort, device: {} as DevicePort }).filter((t) => !kept.has(t.name)).map((t) => [t.name, why]));
}

export class ToolRegistry {
  private readonly providers: ToolProvider[] = [];

  /** Add a source of tools. Returns how to take it away again, for one that can come and go. */
  register(provider: ToolProvider): () => void {
    this.providers.push(provider);
    return () => { const i = this.providers.indexOf(provider); if (i >= 0) this.providers.splice(i, 1); };
  }

  /**
   * The tools this session can run, in the order its mode leads with. A name
   * offered twice keeps its first registration, so a later provider can never
   * shadow a built-in. A group switched off in Settings is left out, for
   * every brain and the MCP server alike. Connector tools past the on-demand
   * threshold are held back behind find_tools and use_tool, decided each time
   * a session builds its tools: at its start, and on a turn after a switch
   * changed what they offer. O(n log n) in the number of tools.
   *
   * In the hosted profile only allowlisted groups are offered at all — the
   * wall below — so no shell, file, screen, connector or skill tool reaches a
   * hosted model whatever the session carries or the settings say.
   */
  tools(profile: Ordering, s: Session, mode: OnDemandMode = onDemandMode()): ToolSet {
    const rank = new Map(profile.order.map((name, i) => [name, i]));
    const seen = new Set<string>();
    const off = disabledGroups();
    const hosted = isHostedProfile();
    // A folder-scoped character keeps only the tool groups its card allows
    // (files + web); every other group — shell, screen, connectors — is out.
    const scoped = allowedGroupsFor(s.speakerId);
    const offered = this.providers.flatMap((p) => p(s)).filter((t) => {
      if (seen.has(t.name) || !(t.available?.(s) ?? true)) return false;
      if (scoped && (!t.group || !scoped.includes(t.group))) return false;
      if (t.group && off.has(t.group)) return false;
      // The hosted wall, second layer: only allowlisted groups reach the model,
      // grouped or not — an ungrouped tool (read_skill_file) has no group to
      // switch off, so the group check above cannot see it.
      if (hosted && (!t.group || !HOSTED_ALLOWED_GROUPS.has(t.group))) return false;
      seen.add(t.name);
      return true;
    });
    const at = (t: Tool, i: number) => rank.get(t.name) ?? profile.order.length + i;
    const ranked = offered.map((t, i) => ({ t, r: at(t, i) })).sort((a, b) => a.r - b.r);
    const all = ranked.map((x) => x.t);
    const held = all.filter((t) => t.connector);
    if (!onDemandActive(mode, held)) return new ToolSet(all);
    return new ToolSet([...all.filter((t) => !t.connector), ...onDemandTools(held)], held);
  }
}

/** The registry every session queries. */
export const registry = new ToolRegistry();
registry.register(builtins);
