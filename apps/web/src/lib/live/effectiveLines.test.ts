import { describe, expect, it } from "vitest";
import { DEFAULT_CALL_LINES } from "@companion/shared";
import { effectiveCallLines, explicitCallLines } from "./effectiveLines";

const raw = JSON.stringify(DEFAULT_CALL_LINES);
const providers = [
  { kind: "inception", hasKey: true, name: "Inception" },
  { kind: "nvidia", hasKey: true, name: "NVIDIA NIM" }, // already a Cast line
  { kind: "openai", hasKey: false, name: "OpenAI" }, // key cleared: hidden
];

describe("effectiveCallLines", () => {
  it("adds an automatic line only for a keyed provider with no line", () => {
    const lines = effectiveCallLines(raw, providers);
    expect(lines.map((l) => l.id)).toContain("provider-inception");
    expect(lines.map((l) => l.id)).not.toContain("provider-nvidia");
    expect(lines.map((l) => l.id)).not.toContain("provider-openai");
    const auto = lines.find((l) => l.id === "provider-inception")!;
    // No model frozen in code: the provider's live default resolves at call time.
    expect(auto).toMatchObject({ name: "Inception", operator: "provider-inception", provider: "inception", model: "" });
  });

  it("uses the owner's provider name and never saves automatic lines into Cast", () => {
    const lines = effectiveCallLines(raw, providers, JSON.stringify({ inception: "My Mercury" }));
    expect(lines.find((l) => l.id === "provider-inception")?.name).toBe("My Mercury");
    expect(explicitCallLines(raw).map((l) => l.id)).toEqual(DEFAULT_CALL_LINES.map((l) => l.id));
  });

  it("re-adding a cleared key restores the same line and name", () => {
    const hidden = effectiveCallLines(raw, providers.filter((p) => !p.hasKey));
    const restored = effectiveCallLines(raw, providers, JSON.stringify({ inception: "My Mercury" }));
    expect(hidden.find((l) => l.id === "provider-inception")).toBeUndefined();
    expect(restored.find((l) => l.id === "provider-inception")?.name).toBe("My Mercury");
  });
});
