"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTheme } from "next-themes";
import { Monitor, Sun, Moon, Keyboard, FolderOpen } from "lucide-react";
import { BUILTIN_PROVIDERS } from "@companion/harness/registry";
import { isHosted } from "@/lib/hosted";
import { api } from "@/lib/api";
import { useUi } from "@/lib/uiStore";
import { bridge, desktopPlatform, isDesktop, MOD } from "@/lib/platform";
import { toast } from "@/lib/toast";
import type { InsertionMethod } from "@companion/flow-store";
import { Switch, Button, Input, ListGroup, ListRow, Segmented, type SegOption, Select, Textarea, Advanced, Slider } from "@/components/ui";
import { setZoom, useZoom, zoomLabel } from "@/lib/zoom";
import { useFlowConfig } from "@/lib/flow/useFlowConfig";
import { cn } from "@/lib/cn";
import { Section } from "./Section";
import { OneLine, QueryState, StatusDot } from "./common";
import { HowYouTalk } from "./HowYouTalk";
import { ProviderKeyField } from "./ProviderKeyField";

const THEMES = [
  { id: "system", label: "System", icon: Monitor },
  { id: "light", label: "Light", icon: Sun },
  { id: "dark", label: "Dark", icon: Moon },
] as const;

function ThemePicker() {
  const { theme, setTheme } = useTheme();
  // next-themes resolves on the client only — avoid a hydration mismatch.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const active = mounted ? theme ?? "system" : "system";
  return <Segmented label="Theme" options={THEMES} value={active as (typeof THEMES)[number]["id"]} onChange={setTheme} />;
}

/** Glass or Flat for the whole app. Only the desktop app has a desktop to show
 *  through, so the row is absent in a browser. Hidden for now: Glass is the
 *  only look offered, and the choice stays in the appearance store for later. */

/** How large everything in the window is. Only the desktop app has it (a browser
 *  has its own zoom), so the row is absent on the web. */
function ZoomRow() {
  const z = useZoom();
  if (!z) return null;
  return (
    <div id="set-general-zoom">
      <ListRow label="UI scale" detail={z.factor === 1 ? "Default size" : `${zoomLabel(z.factor)} of the default size`}
        info={`Makes everything in this window larger or smaller. ${MOD} and = zooms in, ${MOD} and - zooms out, ${MOD} and 0 resets.`}>
        <div className="flex items-center gap-2">
          <Select aria-label="UI scale" value={String(z.factor)} onChange={(e) => setZoom(Number(e.target.value))}>
            {z.steps.map((s) => <option key={s} value={String(s)}>{zoomLabel(s)}</option>)}
          </Select>
          <Button size="sm" onClick={() => setZoom(1)} disabled={z.factor === 1}>Reset</Button>
        </div>
      </ListRow>
    </div>
  );
}

type Desk = {
  loginItem?: (v?: boolean) => Promise<boolean>;
  endOnLock?: (v?: boolean) => Promise<boolean>;
};
const desk = (): Desk => (typeof window !== "undefined" ? ((window as unknown as { openlive?: Desk }).openlive ?? {}) : {});

function LoginItemToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { void desk().loginItem?.().then(setOn).catch(() => setOn(null)); }, []);
  if (on === null) return null;
  // Settle on what the OS reports back: it can refuse (macOS approval, a policy).
  const flip = () => { const next = !on; setOn(next); void desk().loginItem?.(next).then(setOn).catch(() => setOn(!next)); };
  return (
    <ListRow asLabel label="Open at login" detail="Starts in the background" info="Starts in the background when you log in, so Computer Use is ready without opening a window.">
      <Switch on={on} onFlip={flip} />
    </ListRow>
  );
}

function EndOnLockToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => { void desk().endOnLock?.().then(setOn).catch(() => setOn(null)); }, []);
  if (on === null) return null;
  const flip = () => { const next = !on; setOn(next); void desk().endOnLock?.(next).then(setOn).catch(() => setOn(!next)); };
  return (
    <div id="set-general-lock">
      <ListRow asLabel label="End Computer Use and calls when the screen locks" detail="Sleep always ends them"
        info="Computer Use closes and a call ends on lock. Turn this off to keep going while the screen is locked. Computer Use keeps listening then and can still act on this computer.">
        <Switch on={on} onFlip={flip} />
      </ListRow>
    </div>
  );
}

/** Whether transcripts show her thinking, folded under each reply. Off on the
 *  website (visitors get what she said, not how); dig here to turn it back on.
 *  Unset means on everywhere else, off on the hosted site. */
function ReasoningToggle() {
  const hosted = isHosted();
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const rec = (settings ?? {}) as Record<string, string>;
  const key = hosted ? "siteShowReasoning" : "showReasoning";
  const on = rec[key] === "1";
  const save = useMutation({
    mutationFn: (v: boolean) => api.updateSettings({ [key]: v ? "1" : "0" }),
    onSuccess: (st) => qc.setQueryData(["settings"], st),
    onError: () => toast("Couldn’t save that. Try again."),
  });
  return (
    <ListRow asLabel label="Show her reasoning" detail="Under each reply"
      info="Off keeps transcripts to what she actually said. Her thinking is still saved with the call — turning this back on reveals it, including on past calls.">
      <Switch on={on} onFlip={() => save.mutate(!on)} />
    </ListRow>
  );
}

/** What the assistant is called. Ships as "Alice", built by SIFTA; the
 *  person's name for it reaches the window title, the tray and About, and
 *  the name every brain answers to in its prompt. Debounced save, like the
 *  instructions below. */
function AssistantName() {
  const { data } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const value = text ?? (data as Record<string, string> | undefined)?.assistantName ?? "";

  const onChange = (v: string) => {
    setText(v);
    setSaved(false);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void api.updateSettings({ assistantName: v })
        .then(() => { setSaved(true); setTimeout(() => setSaved(false), 1500); })
        .catch(() => toast("Couldn’t save the name. Keep typing to try again."));
    }, 600);
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="Alice" aria-label="Assistant name" />
      <div className="flex items-center gap-3 text-caption text-faint">
        <OneLine text="What she answers to." className="flex-1" />
        <span className="ml-auto shrink-0 tabular-nums">{saved ? "Saved" : ""}</span>
      </div>
    </div>
  );
}

/** Your own name, as the transcript shows it over your lines. Until you set
 *  one, the first call assigns a numbered guest name ("Imperial Daily #n")
 *  and saves it here; clearing the field brings a fresh number next call. */
function YourName() {
  const { data } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const value = text ?? (data as Record<string, string> | undefined)?.displayName ?? "";

  const onChange = (v: string) => {
    setText(v);
    setSaved(false);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void api.updateSettings({ displayName: v })
        .then(() => { setSaved(true); setTimeout(() => setSaved(false), 1500); })
        .catch(() => toast("Couldn’t save your name. Keep typing to try again."));
    }, 600);
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <Input value={value} onChange={(e) => onChange(e.target.value)} placeholder="Imperial Daily #34" aria-label="Your name" />
      <div className="flex items-center gap-3 text-caption text-faint">
        <OneLine text="Next to hers in the transcript." className="flex-1" />
        <span className="ml-auto shrink-0 tabular-nums">{saved ? "Saved" : ""}</span>
      </div>
    </div>
  );
}

/** Free-text custom instructions, injected into the built-in assistant's system
 *  prompt AND every coding agent's session preamble. Debounced save. */
function CustomInstructions() {
  const { data } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const value = text ?? (data as Record<string, string> | undefined)?.customInstructions ?? "";

  const onChange = (v: string) => {
    setText(v.slice(0, 2000));
    setSaved(false);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void api.updateSettings({ customInstructions: v.slice(0, 2000) })
        .then(() => { setSaved(true); setTimeout(() => setSaved(false), 1500); })
        .catch(() => toast("Couldn’t save your instructions. Keep typing to try again."));
    }, 600);
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea value={value} onChange={(e) => onChange(e.target.value)} rows={4}
        placeholder={'e.g. "Keep answers to one sentence unless I ask for detail. Call me Yash. Casual tone."'} />
      <div className="flex items-center gap-3 text-caption text-faint">
        <OneLine text="From the next call." className="flex-1" />
        <span className="ml-auto shrink-0 tabular-nums">{saved ? "Saved" : `${value.length} / 2000`}</span>
      </div>
    </div>
  );
}

/** Alice's working folder: where files she makes go when no place is named
 *  (~/Documents/Alice unless changed). The server reports the effective path
 *  plus the default, so Reset here clears back to that default. */
function WorkingFolderRow() {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const [text, setText] = useState<string | null>(null);
  const effective = settings?.workspaceRoot ?? "";
  const isDefault = !effective || effective === settings?.workspaceRootDefault;
  const value = text ?? effective;
  const save = useMutation({
    mutationFn: (workspaceRoot: string) => api.updateSettings({ workspaceRoot }),
    onSuccess: (s) => { qc.setQueryData(["settings"], s); setText(null); },
    onError: () => toast("Couldn’t save that folder. Try again."),
  });
  const browse = async () => {
    if (!bridge) return;
    try { const p = await bridge("pick_folder"); if (p) save.mutate(p); }
    catch { toast("Couldn’t open the folder picker."); }
  };
  const commit = () => { const v = value.trim(); if (v && v !== effective) save.mutate(v); else setText(null); };
  return (
    <ListRow label="Files folder" detail={isDefault ? "Default" : "Your folder"} info="Where Alice puts files she makes when you don’t name a place. “On my desktop” still means your Desktop. Picked project folders in a call still win for that call.">
      <div className="flex min-w-0 flex-1 basis-64 items-center gap-2">
        <Input value={value} onChange={(e) => setText(e.target.value)} onBlur={commit}
          onKeyDown={(e) => { if (e.key === "Enter") commit(); }}
          spellCheck={false} aria-label="Files folder path" className="min-w-0 flex-1 font-mono" placeholder="~/Documents/Alice" />
        {bridge && <Button size="sm" onClick={() => void browse()} aria-label="Choose a files folder"><FolderOpen /> Change</Button>}
        <Button size="sm" onClick={() => save.mutate("")} disabled={isDefault || save.isPending}>Reset</Button>
      </div>
      {text !== null && text.trim() && text.trim() !== effective && (
        <div className="basis-full"><Button size="sm" onClick={commit} disabled={save.isPending}>Save folder</Button></div>
      )}
    </ListRow>
  );
}

const METHODS: SegOption<InsertionMethod>[] = [{ id: "paste", label: "Paste" }, { id: "type", label: "Type it out" }];

/** How Flow and Dictate put text where the cursor is. Stored in Flow's config,
 *  whose `insertion` keys the input addon reads on every paste. */
function TypingAtCursor() {
  const { config, save, error, saving, loading, refetch } = useFlowConfig();
  if (!config) return <QueryState loading={loading} error={error || null} retrying={false} onRetry={refetch} what="read the typing settings" />;
  const { insertion } = config;
  return (
    <div className="flex flex-col gap-2">
      <ListGroup>
        <ListRow label="How text goes in" info="Paste is instant. Type it out works in apps that block paste.">
          <Segmented label="How text goes in" value={insertion.method} options={METHODS} onChange={(method) => save({ insertion: { method } })} />
        </ListRow>
        <div id="set-general-clipboard">
          <ListRow label="Put my clipboard back" detail={insertion.restoreClipboard ? "After every paste" : "Pasted text stays on it"} asLabel
            info="A paste goes through the clipboard. On, what you had copied comes back right after. Off, what Computer Use typed stays there to paste again.">
            <Switch on={insertion.restoreClipboard} onFlip={() => save({ insertion: { restoreClipboard: !insertion.restoreClipboard } })} />
          </ListRow>
        </div>
        <Advanced id="flow:typing" label="Advanced timing" className="py-1">
          <div className={cn("flex flex-col gap-3", insertion.method !== "paste" && "opacity-60")}>
            <Slider label="Hold the modifier for" min={0} max={300} step={10} value={insertion.modifierHoldMs} commitOnRelease saving={saving}
              format={(v) => `${v} ms`} onChange={(modifierHoldMs) => save({ insertion: { modifierHoldMs } })} />
            <Slider label="Wait before putting the clipboard back" min={0} max={1000} step={25} value={insertion.clipboardQuietMs} commitOnRelease saving={saving}
              format={(v) => `${v} ms`} onChange={(clipboardQuietMs) => save({ insertion: { clipboardQuietMs } })} />
            <Slider label="Give up waiting after" min={1000} max={20_000} step={500} value={insertion.clipboardTimeoutMs} commitOnRelease saving={saving}
              format={(v) => `${(v / 1000).toFixed(1)} s`} onChange={(clipboardTimeoutMs) => save({ insertion: { clipboardTimeoutMs } })} />
          </div>
        </Advanced>
      </ListGroup>
      {error && <p className="text-label text-destructive-text">{error}</p>}
    </div>
  );
}

/** Hosted only: who is signed in on this browser, and the way out. Absent
 *  everywhere else (local and desktop runs have no accounts). */
function AccountRow() {
  const [me, setMe] = useState<{ email: string; name: string } | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live && d?.email) setMe(d); })
      .catch(() => {});
    return () => { live = false; };
  }, []);
  if (!me) return null;
  const signOut = async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    location.href = "/signin";
  };
  return (
    <ListRow label="Account" detail={`Signed in with Google as ${me.email}`}>
      <Button size="sm" onClick={signOut}>Sign out</Button>
    </ListRow>
  );
}

/** Hosted only: what answers your calls. Alice of SIFTA is the offer (free,
 *  ours); your own provider key is the alternative, set up
 *  here in one place: pick the provider, paste the key, the site does the rest.
 *  No model menu: what the site offers is what runs. */
function HostedInference() {
  const qc = useQueryClient();
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const { data: providers = [] } = useQuery({ queryKey: ["providers"], queryFn: api.providers });
  const own = providers.find((p) => p.hasKey);
  const sifta = ((settings as Record<string, string> | undefined)?.liveProviderId || "ollama") === "ollama";
  const [pick, setPick] = useState("openai");
  const save = useMutation({
    mutationFn: (patch: Record<string, string>) => api.updateSettings(patch),
    onSuccess: (s) => { qc.setQueryData(["settings"], s); void qc.invalidateQueries({ queryKey: ["models"] }); },
    onError: () => toast("Couldn’t save that. Try again."),
  });
  // The site sets it up for them: a key just pasted becomes the provider in
  // use, with its recommended model. SIFTA stays the default until then.
  useEffect(() => {
    if (own && sifta && !save.isPending) save.mutate({ liveProviderId: own.kind, liveModel: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a newly saved key moves it
  }, [own?.kind, sifta]);
  return (
    <Section id="set-general-inference" title="Inference" desc="Who answers your calls on this website.">
      <ListGroup>
        <ListRow label="Alice of SIFTA Free" detail={sifta ? "In use: free, ours" : "Free, ours"}>
          {sifta ? <StatusDot tone="success">In use</StatusDot> : <Button size="sm" onClick={() => save.mutate({ liveProviderId: "ollama" })}>Use</Button>}
        </ListRow>
        <ListRow label="Your own API" detail="Pick your provider and paste its key. The site sets it up.">
          <div className="flex min-w-0 basis-full flex-col gap-2">
            <Select value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Your provider">
              {BUILTIN_PROVIDERS.filter((p) => !p.keyless).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
            <ProviderKeyField key={pick} kind={pick} />
          </div>
        </ListRow>
      </ListGroup>
    </Section>
  );
}

export function GeneralSettings() {
  const openShortcuts = useUi((s) => s.setShortcutsOpen);
  const hosted = isHosted();
  return (
    <div className="flex flex-col gap-7">
      {hosted && (
        <Section id="set-general-account" title="Account" desc="Your Google sign-in on this browser.">
          <ListGroup>
            <AccountRow />
          </ListGroup>
        </Section>
      )}
      {hosted && <HostedInference />}
      {/* The website's own setup — call lines and each character's face and
          voice — is the owner's, written from the app: a visitor reached the
          site by its public name and sets neither who answers nor the model.
          The site reads what this app saves. */}

      <Section id="set-general-appearance" title="Appearance" desc="Applies everywhere, instantly.">
        <ListGroup>
          <ListRow label="Theme"><ThemePicker /></ListRow>
          <ZoomRow />
        </ListGroup>
      </Section>

      {isDesktop && (
        <Section id="set-general-startup" title="Startup" desc="Ready when you sit down.">
          <ListGroup className="empty:hidden">
            <LoginItemToggle />
            {(desktopPlatform === "darwin" || desktopPlatform === "win32") && <EndOnLockToggle />}
          </ListGroup>
        </Section>
      )}

      {!hosted && (
        <Section id="set-general-talk" title="How you talk" desc="Computer Use and calls.">
          <HowYouTalk />
        </Section>
      )}

      {!hosted && (
        <Section id="set-general-typing" title="Typing at cursor" desc="How Computer Use puts text in other apps.">
          <TypingAtCursor />
        </Section>
      )}

      {/* Her name, your name and your words are the owner's: on the website they
          are ours to set, and she learns the visitor from their own data rather
          than from a form. The site's visitors get no box that renames her for
          everyone. */}
      {!hosted && (
        <Section id="set-general-style" title="Assistant style" desc="Her name, yours, and your words.">
          <AssistantName />
          <YourName />
          <CustomInstructions />
          <ReasoningToggle />
        </Section>
      )}

      {!hosted && (
        <Section id="set-general-workspace" title="Files folder" desc="Where Alice puts files she makes when you don’t name a place.">
          <ListGroup>
            <WorkingFolderRow />
          </ListGroup>
        </Section>
      )}

      <Section id="set-general-shortcuts" title="Keyboard shortcuts" desc="Every shortcut in one sheet.">
        <ListGroup>
          <ListRow label="All shortcuts" detail="Press ? anywhere">
            <Button size="sm" onClick={() => openShortcuts(true)}><Keyboard /> Open sheet</Button>
          </ListRow>
        </ListGroup>
      </Section>
    </div>
  );
}
