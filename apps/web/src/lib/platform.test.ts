import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseScreenSource, listScreenSources, SCREEN_SYSTEM_PICKER_COPY, screenPickerTipFor } from "./platform";

afterEach(() => {
  vi.unstubAllGlobals();
});

const stub = (screen?: unknown) => {
  vi.stubGlobal("window", { openlive: screen === undefined ? undefined : { screen } });
};

describe("listScreenSources", () => {
  it("returns null in the browser, where the native picker does the job", async () => {
    stub(undefined);
    expect(await listScreenSources()).toBeNull();
  });

  it("passes main's list through, and an empty list when denied", async () => {
    const sources = [{ id: "screen:1", name: "Main", kind: "screen", thumbnail: "" }];
    stub({ sources: async () => sources });
    expect(await listScreenSources()).toBe(sources);
    stub({ sources: async () => [] });
    expect(await listScreenSources()).toEqual([]);
  });

  it("fails closed to an empty list, never a throw", async () => {
    stub({ sources: async () => { throw new Error("denied"); } });
    expect(await listScreenSources()).toEqual([]);
    stub({ sources: async () => null });
    expect(await listScreenSources()).toEqual([]);
  });
});

describe("screenPickerTipFor", () => {
  const base = { desktop: false, mac: true, chrome: true, extended: true };
  it("names the macOS system picker workaround only for browser Safari/Chrome on a Mac with an extended desktop", () => {
    expect(screenPickerTipFor(base)).toBe(SCREEN_SYSTEM_PICKER_COPY);
    expect(screenPickerTipFor({ desktop: false, mac: true, chrome: false, safari: true, extended: true })).toBe(SCREEN_SYSTEM_PICKER_COPY);
    expect(screenPickerTipFor({ ...base, desktop: true })).toBeNull();
    expect(screenPickerTipFor({ ...base, extended: false })).toBeNull();
    expect(screenPickerTipFor({ ...base, chrome: false })).toBeNull();
    expect(screenPickerTipFor({ ...base, mac: false })).toBeNull();
  });
});

describe("chooseScreenSource", () => {
  it("remembers the pick for the next share, and is a no-op in the browser", async () => {
    const choose = vi.fn(async () => true);
    stub({ choose });
    await chooseScreenSource("window:42");
    expect(choose).toHaveBeenCalledWith("window:42");
    stub(undefined);
    await expect(chooseScreenSource("screen:1")).resolves.toBeUndefined();
  });
});
