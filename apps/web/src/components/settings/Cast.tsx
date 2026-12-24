"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BUILTIN_PROVIDERS, isLoopbackUrl, providerLineModel } from "@companion/harness/registry";
import { orderCallLines, type CallLine } from "@companion/shared";
import { effectiveCallLines, explicitCallLines } from "@/lib/live/effectiveLines";
import { api } from "@/lib/api";
import { toast } from "@/lib/toast";
import { Button, Input, ListGroup, ListRow, Select } from "@/components/ui";
import { Section } from "./Section";
import { ProviderKeyField } from "./ProviderKeyField";

// The website's own setup, edited in the app — never on the site: a visitor
// sets neither who answers nor the model, and the main characters are ours.
//   • Call lines — one row per inference line. Pick the character, the
//     provider, and (when the provider lists models) the model. A line left
//     handed to its coding agent is answered by that agent.
// Owner-set, stored as JSON settings, read by the agent in the hosted profile
// only, so the app's own model and voice settings are untouched.

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-caption text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

export function Cast() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: api.settings });
  const rec = (settings.data ?? {}) as Record<string, string>;
  const { data: configuredProviders = [] } = useQuery({ queryKey: ["providers"], queryFn: api.providers });
  const { data: charData } = useQuery({ queryKey: ["characters"], queryFn: api.characters, staleTime: 60_000 });
  const cards = charData?.characters ?? [];
  const { data: agents = [] } = useQuery({ queryKey: ["agents"], queryFn: api.agents, staleTime: 60_000 });
  const agentLabelFor = (operator: string) => agents.find((a) => a.id === operator)?.label ?? (operator === "copilot" ? "GitHub Copilot" : undefined);
  const agentIds = useMemo(() => new Set(agents.map((a) => a.id)), [agents]);

  // Lines saved in Cast are the ones the owner edits. A provider with a saved
  // API key but no line of its own also gets one — shown here read-only, from
  // the same merge the agent and the Cast menu use. It never enters the JSON.
  const savedLines = useMemo(() => explicitCallLines(rec.callLines), [rec.callLines]);
  const autoLines = useMemo(
    () => effectiveCallLines(rec.callLines, configuredProviders, rec.providerDisplayNames).filter((l) => !savedLines.some((s) => s.id === l.id)),
    [rec.callLines, rec.providerDisplayNames, configuredProviders, savedLines],
  );
  const [lines, setLines] = useState<CallLine[]>(savedLines);
  // Re-seed when what is saved changes (load, or our own save landing).
  useEffect(() => setLines(explicitCallLines(rec.callLines)), [rec.callLines]);

  const save = useMutation({
    mutationFn: (patch: Record<string, string>) => api.updateSettings(patch),
    onSuccess: (s) => {
      qc.setQueryData(["settings"], s);
      void qc.invalidateQueries({ queryKey: ["characters"] });
      toast("Website settings saved.");
    },
    onError: () => toast("Couldn't save that. Try again.", "error"),
  });

  // Every local keyless server (Ollama) can serve a line; paid
  // providers need a saved key.
  const providers = useMemo(() => BUILTIN_PROVIDERS.filter((p) => !p.keyless || isLoopbackUrl(p.baseURL)), []);
  const linesDirty = JSON.stringify(lines) !== JSON.stringify(savedLines);
  // The owner's name for each provider: one name, shared by the automatic line,
  // its host character and the Models → Name box.
  const displayNames: Record<string, string> = useMemo(() => {
    try { return JSON.parse(rec.providerDisplayNames ?? "{}") as Record<string, string>; } catch { return {}; }
  }, [rec.providerDisplayNames]);
  const renameProvider = (providerId: string, name: string) =>
    save.mutate({ providerDisplayNames: JSON.stringify({ ...displayNames, [providerId]: name.trim() }) });
  // The owner's speaking-rate multiplier per character: 1.13 speaks 13% faster.
  const speeds: Record<string, number> = useMemo(() => {
    try { return JSON.parse(rec.characterSpeeds ?? "{}") as Record<string, number>; } catch { return {}; }
  }, [rec.characterSpeeds]);
  const setSpeed = (characterId: string, speed: number) =>
    save.mutate({ characterSpeeds: JSON.stringify({ ...speeds, [characterId]: speed }) });

  const providerName = (id: string) => displayNames[id]?.trim() || BUILTIN_PROVIDERS.find((p) => p.id === id)?.name || id;
  const providerOptions = useMemo(() => {
    const base = providers.map((p) => ({ id: p.id, label: providerName(p.id) }));
    const extra = [...lines.map((l) => l.provider), ...autoLines.map((l) => l.provider)]
      .filter((id): id is string => !!id && !base.some((p) => p.id === id));
    return [...base, ...Array.from(new Set(extra)).map((id) => ({ id, label: providerName(id) }))];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- providerName reads the saved names
  }, [providers, lines, autoLines, displayNames]);

  const cardName = (operator: string) => cards.find((c) => c.id === operator)?.name ?? lines.find((l) => l.operator === operator)?.name ?? operator;

  const setField = (i: number, patch: Partial<CallLine>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  // Picking a character follows the line's label unless the owner gave it a
  // custom one (a model variant such as "Alice of SIFTA Free — Glimmer").
  const pickCharacter = (i: number, operator: string) =>
    setLines((ls) => ls.map((l, j) => {
      if (j !== i) return l;
      const wasDefault = !l.name || l.name === "New line" || l.name === "New inference character" || l.name === cardName(l.operator);
      return { ...l, operator, agentModel: undefined, ...(wasDefault ? { name: cardName(operator) } : {}) };
    }));

  const pickProvider = (i: number, provider: string) =>
    setField(i, { provider, model: "", agentModel: undefined });

  // "The name I remember": type part of a name, operator, provider or model and
  // only the matching cast members stay — seeing the name is how it comes back.
  const [find, setFind] = useState("");
  const q = find.trim().toLowerCase();
  const matches = (l: CallLine) =>
    !q || `${l.name} ${l.operator} ${l.id} ${providerName(l.provider)} ${l.model}`.toLowerCase().includes(q);
  // One list in reading order: Alice first, then the automatic inference lines,
  // then the saved cast. `i` is the saved index an editable row writes back to.
  const savedIndex = new Map(lines.map((l, i) => [l.id, i] as const));
  const rows = orderCallLines([...lines, ...autoLines]).filter(matches).map((l) => {
    const i = savedIndex.get(l.id);
    return i === undefined ? { kind: "auto" as const, l } : { kind: "saved" as const, l, i };
  });
  // A new inference character: one more line, named and served by its operator
  // until the owner gives it a provider and model.
  const addLine = () => {
    const id = `character-${Date.now().toString(36)}`;
    const operator = cards[0]?.id ?? "alice";
    setLines((ls) => [...ls, { id, name: "New line", operator, provider: "", model: "" }]);
  };

  // A single compact key editor: a provider's model list only becomes available
  // after its key is saved (inline next to a line that needs one, or here).
  // It starts on the first provider that already has a key (or Ollama's local
  // address), never on a strange "OpenAI — no key yet" demand.
  const [keyProvider, setKeyProvider] = useState("ollama");
  const [keyProviderPicked, setKeyProviderPicked] = useState(false);
  const keyedProviderIds = useMemo(() => new Set(configuredProviders.filter((r) => r.hasKey).map((r) => r.kind)), [configuredProviders]);
  useEffect(() => {
    if (keyProviderPicked) return;
    const withKey = configuredProviders.find((r) => r.hasKey)?.kind;
    if (withKey) setKeyProvider(withKey);
  }, [configuredProviders, keyProviderPicked]);
  const keyProviderInfo = BUILTIN_PROVIDERS.find((p) => p.id === keyProvider);

  return (
    <Section id="set-general-lines" title="Cast"
      desc="Pick a character, provider and model for each call line."
      action={<span className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={addLine}>New line</Button>
        <Button size="sm" variant="primary" disabled={!linesDirty || save.isPending} onClick={() => save.mutate({ callLines: JSON.stringify(lines) })}>{save.isPending ? "Saving…" : "Save"}</Button>
      </span>}>
      <div className="mb-3 max-w-sm">
        <Input value={find} onChange={(e) => setFind(e.currentTarget.value)} aria-label="Find a cast member by name"
          placeholder="Find a line — name, provider or model" maxLength={80} />
      </div>
      <ListGroup>
        {rows.map((row) => row.kind === "saved" ? (
          <CastLineRow key={row.l.id} line={row.l} cards={cards} cardName={cardName(row.l.operator)}
            agentLabel={row.l.provider ? undefined : agentLabelFor(row.l.operator)}
            agentId={row.l.provider ? undefined : (agentIds.has(row.l.operator) ? row.l.operator : undefined)}
            providerOptions={providerOptions} configured={keyedProviderIds}
            onChange={(patch) => setField(row.i, patch)}
            onCharacter={(operator) => pickCharacter(row.i, operator)}
            onProvider={(provider) => pickProvider(row.i, provider)} />
        ) : (
          <ListRow key={row.l.id} label={row.l.name} detail={`Model · Operator: ${providerName(row.l.operator)} · ${providerName(row.l.provider)}${row.l.model ? ` · ${row.l.model}` : ""} · added with its API key`}>
            <div className="grid w-full min-w-0 items-center gap-2 sm:grid-cols-3">
              <AutoLineName line={row.l} saved={displayNames[row.l.provider]} onSave={(name) => renameProvider(row.l.provider, name)} />
              <SpeedBox saved={speeds[row.l.operator]} onSave={(speed) => setSpeed(row.l.operator, speed)} />
              <p className="min-w-0 text-caption text-faint">From the saved {providerName(row.l.provider)} key. The name is what visitors see; clear the key to hide the line.</p>
            </div>
          </ListRow>
        ))}
        {!rows.length && <p className="px-2.5 py-1.5 text-caption text-muted-foreground">No cast member matches “{find.trim()}”.</p>}
        <ListRow label="API key (optional)" detail="Only for API providers — local Ollama, coding agents and OpenCode Go need none.">
          <div id="set-models-provider" className="grid w-full min-w-0 gap-2 sm:grid-cols-2">
            <Select aria-label="API key provider" value={keyProvider} onChange={(e) => { setKeyProviderPicked(true); setKeyProvider(e.currentTarget.value); }}>
              {BUILTIN_PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>{providerName(p.id)}{keyedProviderIds.has(p.id) ? " · key saved" : ""}</option>
              ))}
            </Select>
            <div className="min-w-0">
              {keyProviderInfo?.keyless
                ? <span className="text-label text-muted-foreground">No key needed — runs on this computer.</span>
                : <ProviderKeyField key={keyProvider} kind={keyProvider} />}
            </div>
          </div>
        </ListRow>
      </ListGroup>
      <p className="mt-2 text-caption text-faint">
        A line handed to its coding agent is answered by that agent. Model lists are fetched live; a provider with no key shows a text field until its key is saved.
      </p>
    </Section>
  );
}

/** One editable line: character → provider → model (fetched for the provider). */
function CastLineRow({ line, cards, cardName, agentLabel, agentId, providerOptions, configured, onChange, onCharacter, onProvider }: {
  line: CallLine;
  cards: { id: string; name: string; agentModel?: string }[];
  cardName: string;
  /** The coding agent that answers when the line is handed to it (e.g. Copilot). */
  agentLabel?: string;
  agentId?: string;
  providerOptions: { id: string; label: string }[];
  configured: Set<string>;
  onChange: (patch: Partial<CallLine>) => void;
  onCharacter: (operator: string) => void;
  onProvider: (provider: string) => void;
}) {
  const { data: models = [], isFetching, error } = useQuery({
    queryKey: ["models", line.provider],
    queryFn: () => api.models(line.provider),
    enabled: !!line.provider,
    retry: false,
    staleTime: 60_000,
  });
  // A provider picked with no model yet gets its recommended (or first) model
  // once the list arrives; the owner can still change it before saving.
  useEffect(() => {
    if (!line.provider || line.model || !models.length) return;
    const preferred = providerLineModel(line.provider);
    onChange({ model: models.some((m) => m.id === preferred) ? preferred : models[0]!.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only fill an empty model
  }, [line.provider, line.model, models]);

  const { data: agentMeta, isFetching: agentLoading } = useQuery({
    queryKey: ["agent-models", agentId],
    queryFn: () => api.agentModels(agentId!),
    enabled: !!agentId && !line.provider,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const info = BUILTIN_PROVIDERS.find((p) => p.id === line.provider);
  const hasModels = models.length > 0;
  // A loaded model list already proves the provider is authenticated — via a
  // saved key, an env var, or (opencode-go) the OpenCode CLI subscription.
  // Only ask for a key when the model fetch failed and none is saved here.
  const needsKey = !!line.provider && !info?.keyless && !hasModels && !isFetching && !!error && !configured.has(line.provider);
  const currentMissing = !!line.model && !models.some((m) => m.id === line.model);
  const knownOps = cards.some((c) => c.id === line.operator) ? cards.map((c) => ({ id: c.id, name: c.name })) : [...cards, { id: line.operator, name: cardName }];

  return (
    <ListRow label={line.name || cardName} className="py-3">
      <div className="grid w-full min-w-0 items-start gap-2 sm:grid-cols-3">
        <Field label="Character">
          <Select aria-label={`${line.id} character`} value={line.operator} onChange={(e) => onCharacter(e.currentTarget.value)} className="w-full">
            {knownOps.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field label="Provider">
          <Select aria-label={`${line.id} provider`} value={line.provider} onChange={(e) => onProvider(e.currentTarget.value)} className="w-full">
            <option value="">{agentLabel ? `${agentLabel} · coding agent` : "Coding agent (none bound)"}</option>
            {providerOptions.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            {line.provider && !providerOptions.some((p) => p.id === line.provider) && <option value={line.provider}>{line.provider}</option>}
          </Select>
        </Field>
        <Field label="Model">
          {!line.provider ? (
            agentId && agentMeta && agentMeta.models.length > 0 ? (
              <Select aria-label={`${line.id} model`} value={line.agentModel ?? ""} onChange={(e) => onChange({ agentModel: e.currentTarget.value || undefined })} className="w-full">
                <option value="">Agent default</option>
                {agentMeta.models.map((m) => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
                {line.agentModel && !agentMeta.models.some((m) => m.id === line.agentModel) && <option value={line.agentModel}>{line.agentModel}</option>}
              </Select>
            ) : (
              <span className="flex items-center py-2 text-label text-muted-foreground">
                {agentId ? (agentLoading ? "Agent default · loading models…" : "Agent default") : "No agent bound"}
                {agentId && !agentLoading && line.agentModel ? ` · ${line.agentModel}` : ""}
              </span>
            )
          ) : hasModels ? (
            <Select aria-label={`${line.id} model`} value={line.model} onChange={(e) => onChange({ model: e.currentTarget.value })} className="w-full">
              {!line.model && <option value="">Choose a model…</option>}
              {currentMissing && <option value={line.model}>{line.model} (not in current list)</option>}
              {models.map((m) => <option key={m.id} value={m.id}>{m.display_name || m.id}</option>)}
            </Select>
          ) : (
            <Input aria-label={`${line.id} model`} value={line.model} onChange={(e) => onChange({ model: e.currentTarget.value })}
              placeholder={isFetching ? "Loading models…" : needsKey ? "Model id (after saving key)" : "Model id"} />
          )}
        </Field>
        {error && !hasModels && (
          <p role="status" className="text-caption text-faint sm:col-span-3">
            {needsKey ? "No key for this provider yet — add it below to load its models." : "Couldn't load this provider's models; enter a model id instead."}
          </p>
        )}
        {needsKey && (
          <div className="min-w-0 sm:col-span-3">
            <ProviderKeyField key={`${line.id}:${line.provider}`} kind={line.provider} />
          </div>
        )}
      </div>
    </ListRow>
  );
}

/** The name box on an automatic (key-backed) line: saved to the provider's
 *  display name, the one name its line, character and Models row share. */
function AutoLineName({ line, saved, onSave }: { line: CallLine; saved?: string; onSave: (name: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      value={draft ?? saved ?? ""}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={(e) => {
        const v = e.currentTarget.value.trim();
        if (v !== (saved ?? "")) onSave(v);
        setDraft(null);
      }}
      placeholder={line.name}
      maxLength={60}
      aria-label={`${line.id} line name`}
    />
  );
}

/** Speaking-rate multiplier for a character: blank or 1 is the app's speed,
 *  saved on blur (0.5–2, the range the voice engines accept). */
function SpeedBox({ saved, onSave }: { saved?: number; onSave: (speed: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      type="number" inputMode="decimal" min={0.5} max={2} step={0.05}
      value={draft ?? (saved ? String(saved) : "")}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={(e) => {
        const n = Number(e.currentTarget.value);
        const next = Number.isFinite(n) && n >= 0.5 && n <= 2 ? n : 1;
        if (next !== (saved ?? 1)) onSave(next);
        setDraft(null);
      }}
      placeholder="speed × (1)"
      aria-label="Speaking speed multiplier"
    />
  );
}
