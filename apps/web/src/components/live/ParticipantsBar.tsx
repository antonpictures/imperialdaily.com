"use client";

import { useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { Plus } from "lucide-react";
import { isAgentId } from "@companion/shared";
import { HOST_ID, addParticipant, removeParticipant } from "@/lib/characters";
import { useLiveStore } from "@/lib/live/liveStore";
import { cn } from "@/lib/cn";
import { Button, Tooltip, menuItem, menuLabel, menuPanel, useMenu } from "@/components/ui";

/** Who is on the call: the host always, guests tapped in. One chip per
 *  participant — lit while they speak, tap a guest to send them home. The
 *  roster stays editable while a coding agent is bound too: the agent gets
 *  the cast facts with its turn and may bring guests on itself; a guest
 *  greets and speaks in their own voice when the host holds the floor. An
 *  agent with its own card leads the row while bound — its face and voice,
 *  lit while it speaks (Kiro) — and joins the Add menu only when it carries
 *  a brain of its own (OpenCode on Iceman). `dock` puts the row inside the
 *  call control bar (compact chips, divider after); `hero` is the standalone
 *  row under the orb/caption. */
/** The host is always on the call, so her chip shows even before the cast list
 *  has loaded (a slow or failed fetch must never make the row vanish). */
type BarPerson = { id: string; name: string; desk: string; portrait?: string; brainProvider?: string; brainModel?: string };

export function ParticipantsBar() {
  const { cast, castEnabled, participants, activeSpeaker, boundAgent, assistantName, lines } = useLiveStore(useShallow((s) => ({
    cast: s.cast, castEnabled: s.castEnabled, participants: s.participants, activeSpeaker: s.activeSpeaker, boundAgent: s.boundAgent, assistantName: s.assistantName, lines: s.lines,
  })));
  // The Cast line name is the served name: an operator character shows under
  // the name the owner gave their line, so renaming the line renames her here.
  const nameFor = (c: BarPerson): string => lines?.find((l) => l.operator === c.id)?.name ?? c.name;
  // The Add list stays to one name per row: the given name only
  // ("Alice of SIFTA Free" → "Alice", "Jensen's Girlfriend Free" → "Jensen").
  const firstName = (c: BarPerson): string => {
    const served = nameFor(c).trim();
    return served.split(/\s+/)[0]?.replace(/['’]s$/, "") || served;
  };
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { open, mounted, requestClose, toggle } = useMenu(ref, menuRef);

  const byId = new Map(cast.map((c) => [c.id, c as BarPerson]));
  // The host is whoever leads the roster — the active line's operator
  // (Radius on his line, Alice by default).
  const hostId = participants[0] ?? HOST_ID;
  const host: BarPerson = byId.get(hostId) ?? { id: hostId, name: hostId === HOST_ID ? assistantName || "Alice" : hostId, desk: "Host" };
  const onCall: BarPerson[] = participants.map((id) => (id === hostId ? host : byId.get(id))).filter((c): c is BarPerson => c !== undefined);
  if (!onCall.some((c) => c.id === hostId)) onCall.unshift(host);
  // Guests to add, plus an agent character carrying its own brain (OpenCode
  // on Iceman) — except the agent bound right now, whose card leads the row.
  const waiting = castEnabled ? cast.filter((c) => !participants.includes(c.id) && (!isAgentId(c.id) || (!!c.brainProvider && !!c.brainModel && boundAgent !== c.id))) : [];
  /** The bound agent's own card, leading the row while it holds the floor.
   *  Not when it is also the host: the host chip below already shows it once. */
  const boundCard = boundAgent && boundAgent !== hostId ? byId.get(boundAgent) : undefined;

  const apply = (next: string[]) => {
    const st = useLiveStore.getState();
    useLiveStore.setState({
      participants: next,
      ...(next.includes(st.activeSpeaker) ? {} : { activeSpeaker: next[0] ?? HOST_ID }),
    });
    st.sendParticipants?.(next);
  };
  const remove = (id: string) => apply(removeParticipant(participants, id, hostId));
  const add = (id: string) => { apply(addParticipant(participants, id, hostId)); requestClose(); };

  const chipFor = (c: BarPerson, speaking: boolean) => (
    <span className={cn(
      "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1 text-label",
      speaking ? "border-foreground/40 font-medium text-foreground" : "border-hairline text-muted-foreground",
    )}>
      {c.portrait && <img src={c.portrait} alt="" aria-hidden className="size-4 shrink-0 rounded-full object-cover" draggable={false} />}
      <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", speaking ? "bg-foreground" : "bg-muted-foreground/40")} />
      <span className="min-w-0 max-w-[10rem] truncate">{nameFor(c)}</span>
    </span>
  );

  return (
    <div className="relative flex flex-wrap items-center gap-1.5" ref={ref}>
      {boundCard && (
        <Tooltip label={`${boundCard.desk} desk — bound coding agent, answering this call`}>
          <span>{chipFor(boundCard, activeSpeaker === boundCard.id)}</span>
        </Tooltip>
      )}
      {onCall.map((c) => {
        const speaking = activeSpeaker === c.id;
        const chip = chipFor(c, speaking);
        return c.id === hostId ? (
          <Tooltip key={c.id} label={`${c.desk} desk — hosts the call`}>
            <span>{chip}</span>
          </Tooltip>
        ) : (
          <Tooltip key={c.id} label={`${c.desk} desk — tap to take off the call`}>
            <button type="button" onClick={() => remove(c.id)} aria-pressed={speaking} aria-label={`${nameFor(c)}, ${c.desk} desk. Tap to take off the call.`}>
              {chip}
            </button>
          </Tooltip>
        );
      })}
      {waiting.length > 0 && (
        <>
          <Tooltip label="Bring a character onto the call">
            <Button variant="ghost" size="sm" onClick={toggle} aria-haspopup="menu" aria-expanded={open} aria-label="Bring a character onto the call">
              <Plus /> Add
            </Button>
          </Tooltip>
          {mounted && (
            <div ref={menuRef} role="menu" aria-label="Characters" className={cn("absolute bottom-full left-0 z-overlay mb-2 w-72 max-w-[calc(100vw-2rem)] overflow-hidden", menuPanel)}>
              <div aria-hidden className={menuLabel}>Multi Agents</div>
              <div className="openlive-scroll max-h-[min(24rem,60vh)] overflow-y-auto overscroll-contain">
                {waiting.map((c) => (
                  <button key={c.id} type="button" role="menuitem" onClick={() => add(c.id)}
                    aria-label={`${nameFor(c)}, ${c.desk} desk. Bring onto the call.`}
                    className={cn(menuItem, "text-left")}>
                    <span className="truncate text-label font-medium text-foreground">{firstName(c)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
