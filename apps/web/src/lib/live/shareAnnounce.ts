// Share state is announced to the server once, when the owner toggles it —
// but the server session is per-socket, and every reconnect (link drop,
// agent restart) starts a fresh one whose screenOn/cameraOn are false.
// Without a re-announce, `look` believes nothing is shared while the
// owner's preview stays on screen. Both connect handlers therefore replay
// the store's current truth through this one decision.
/** Share state on the wire: `_on`/`_off` for both sources. Sending the off
 *  controls too matters: the fresh server session restores the persisted share
 *  intent, which can still say screen_on from the last call while this call's
 *  screen share is off. Without an explicit screen_off every turn carries a
 *  false "shared screen is on but not sending a picture" note. */
export type ShareControl = "screen_on" | "screen_off" | "camera_on" | "camera_off";

export function shareReannounce(state: { screenOn: boolean; cameraOn: boolean }): ShareControl[] {
  return [
    state.screenOn ? "screen_on" : "screen_off",
    state.cameraOn ? "camera_on" : "camera_off",
  ];
}
