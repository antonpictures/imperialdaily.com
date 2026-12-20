import { getSetting, updateSetting } from "@companion/db";
import type { BuiltinToolWire, ToolGroupWire } from "@companion/shared";
import type { Tool } from "./types.js";

// The groups Imperial Daily's own tools come in, as Settings shows and switches them.
// A tool names its group (Tool.group); this table only says how a group reads,
// in the order Settings lists them. A group with no tools is not listed. A
// switch reaches Imperial Daily's tools alone: a coding agent keeps its own built-in
// ones, so a description that overlaps them says whose it is.

export const GROUPS = {
  computer: { name: "Desktop control", icon: "monitor", description: "Sees and drives the apps on your screen", needs: "Needs the desktop app" },
  files: { name: "Files", icon: "folder", description: "Imperial Daily's own file reading and editing", needs: "Needs a folder in a call" },
  find: { name: "Find and undo", icon: "search", description: "Imperial Daily's own file search, and undo for its edits" },
  web: { name: "Web research", icon: "globe", description: "Imperial Daily's own web search and reading, with sources" },
  text: { name: "Text", icon: "type", description: "Types at your cursor and reads selections" },
  assistant: { name: "Assistant", icon: "sparkles", description: "Plans, remembers facts and sees what a call shares" },
  jobs: { name: "Jobs", icon: "briefcase", description: "Takes a job by voice: adds, runs, lists and stops this line's jobs" },
  reminders: { name: "Reminders", icon: "alarm", description: "Timers and reminders, even offline" },
  whatsapp: { name: "WhatsApp", icon: "message-circle", description: "Reads and sends WhatsApp messages through the linked session on this Mac", needs: "Needs wacli linked on this Mac" },
  shell: { name: "Shell", icon: "terminal", description: "Imperial Daily's own command runner", needs: "Needs the desktop app" },
  video: { name: "Video editing", icon: "film", description: "Edits a folder of footage into a finished video, locally", needs: "Needs ffmpeg on this Mac" },
  skills: { name: "Skills", icon: "book", description: "Saves a workflow you describe as a new skill" },
  connectors: { name: "Connectors", icon: "plug", description: "Adds, signs in to and checks your MCP connectors" },
} as const satisfies Record<string, { name: string; icon: string; description: string; needs?: string }>;

export type ToolGroupId = keyof typeof GROUPS;

/**
 * The hosted profile: this process serves strangers (one tenant per process,
 * `OPENLIVE_PROFILE=hosted` set by the supervisor that starts it), so the only
 * groups offered are ones that cannot touch the host — no shell, no files, no
 * screen, no connectors, no skills. Set by the deployment, never by a setting:
 * a tenant must not be able to turn their own wall off. Read per call, like
 * `disabledGroups`, so a test can flip it.
 */
export const isHostedProfile = (): boolean => process.env.OPENLIVE_PROFILE?.trim() === "hosted";

/** The groups a hosted companion may use. Everything else is denied below.
 *  "video" is here because rendering footage is the owner's own work on their
 *  own machine: the edit_video tool itself refuses every identity except the
 *  machine owner (LOCAL_OWNER), so a stranger's session still never reaches
 *  it - the group allowance only lets the owner's own account use it. */
export const HOSTED_ALLOWED_GROUPS: ReadonlySet<ToolGroupId> = new Set(["web", "assistant", "reminders", "video"]);

/**
 * Every group the hosted profile denies, in table order. Derived from the
 * table, so a group added later is denied until it is explicitly allowed —
 * fail-closed, because the cost of a missed denial is a shell for strangers.
 */
export const HOSTED_DENIED_GROUPS: readonly ToolGroupId[] = (Object.keys(GROUPS) as ToolGroupId[]).filter((g) => !HOSTED_ALLOWED_GROUPS.has(g));

/** settings.json key: a comma-separated list, so it reads and edits by hand. */
const OFF_KEY = "disabledToolGroups";

const parse = (v: string | undefined) => new Set((v ?? "").split(",").map((s) => s.trim()).filter(Boolean));

/**
 * The groups switched off. Read fresh, so the next turn sees a change. In the
 * hosted profile the denied groups are always in the set, whatever the setting
 * says: the setting is a preference, the wall is the deployment, and a write
 * to the setting must never be able to re-open a denied group.
 */
export const disabledGroups = (): ReadonlySet<string> => {
  const off = parse(getSetting(OFF_KEY));
  if (isHostedProfile()) for (const g of HOSTED_DENIED_GROUPS) off.add(g);
  return off;
};

export async function setGroupEnabled(id: ToolGroupId, enabled: boolean): Promise<void> {
  await updateSetting(OFF_KEY, (cur) => {
    const off = parse(cur);
    if (enabled) off.delete(id); else off.add(id);
    return [...off].join(",");
  });
}

const ONE_LINE_MAX = 160;

/** A tool's description cut to its first sentence, for a one-line tooltip. */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const one = end >= 0 ? flat.slice(0, end + 1) : flat;
  return one.length > ONE_LINE_MAX ? `${one.slice(0, ONE_LINE_MAX - 1).trimEnd()}…` : one;
}

/**
 * Every grouped tool in GROUPS order, with whether each group is on and why a
 * tool none of this device's sessions get is missing. One pass
 * over the tools and one over the groups: O(tools + groups). A name offered
 * twice keeps its first, as the registry does.
 */
export function groupTools(tools: readonly Tool[], off: ReadonlySet<string>, unavailable: ReadonlyMap<string, string> = new Map()): ToolGroupWire[] {
  const byGroup = new Map<string, BuiltinToolWire[]>();
  const seen = new Set<string>();
  for (const t of tools) {
    if (!t.group || seen.has(t.name)) continue;
    seen.add(t.name);
    const list = byGroup.get(t.group) ?? [];
    const why = unavailable.get(t.name);
    list.push({ name: t.name, description: firstSentence(t.description), asksFirst: !!t.confirm, ...(why && { unavailable: why }) });
    byGroup.set(t.group, list);
  }
  return (Object.entries(GROUPS) as [ToolGroupId, (typeof GROUPS)[ToolGroupId]][]).flatMap(([id, g]) => {
    const list = byGroup.get(id);
    return list ? [{ id, ...g, enabled: !off.has(id), tools: list }] : [];
  });
}
