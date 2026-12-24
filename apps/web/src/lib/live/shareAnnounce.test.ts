import { expect, test } from "vitest";
import { shareReannounce } from "./shareAnnounce";

test("shareReannounce replays exactly the shares the store holds, on or off", () => {
  expect(shareReannounce({ screenOn: true, cameraOn: true })).toEqual(["screen_on", "camera_on"]);
  expect(shareReannounce({ screenOn: true, cameraOn: false })).toEqual(["screen_on", "camera_off"]);
  expect(shareReannounce({ screenOn: false, cameraOn: true })).toEqual(["screen_off", "camera_on"]);
  expect(shareReannounce({ screenOn: false, cameraOn: false })).toEqual(["screen_off", "camera_off"]);
});
