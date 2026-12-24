import { expect, test } from "vitest";
import { modelVision } from "@companion/shared";

test("vision hint stays honest for a known vision provider", () => {
  expect(modelVision("anthropic", "some-vision-model")).toBe(true);
});
