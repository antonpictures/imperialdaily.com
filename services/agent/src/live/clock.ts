// The local clock, answered in code.
//
// The time and date are known exactly on this machine, but asking the model
// made it say it could not see a clock (and ask for the camera to read one) —
// worst when a picture was attached and the clock line got lost in the
// prompt. A plain "what time is it?" is answered here, the same way an exact
// name question is; anything qualified ("what time is it in Tokyo", "when
// does the train leave") is not this clock and still goes to the model.

export type ClockAsk = "time" | "date";

/** "time", "date" or null: a plain question about the clock right here. */
export function localClockQuestion(text: string): ClockAsk | null {
  const t = text.trim().toLowerCase().replace(/[?!.,]+$/g, "").replace(/\s+/g, " ");
  if (!t || t.length > 60) return null;
  // A place, a zone or another subject ("in Tokyo", "for the meeting") means
  // it is not this clock.
  if (/\b(in|at|for|on|until|till)\b/.test(t)) return null;
  if (/^(what('s| is)? the time|what time (is it|is it now|do you have|have you got)|do you know (the|what) time|tell me (the|what) time|current time)\b/.test(t)) return "time";
  if (/^(what('s| is)? (today'?s? date|the date|the day|today)|what day is (it|today)|what is the date)\b/.test(t)) return "date";
  return null;
}

/** What to say for that question: the local time or date, in plain spoken words. */
export function clockAnswer(ask: ClockAsk, now: Date = new Date()): string {
  if (ask === "date") {
    return `It's ${now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}.`;
  }
  const time = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(now)
    .find((p) => p.type === "timeZoneName")?.value ?? "";
  return `It's ${time}${zone ? ` ${zone}` : ""}.`;
}
