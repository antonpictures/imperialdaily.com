import type { NextConfig } from "next";
import { join } from "node:path";

// CSP for the app. The canvas renders model-authored HTML DIRECTLY in the app
// document (no iframe), so its scripts run in-origin — connect-src is the main
// exfiltration fence, object-src/frame-src none block plugin/iframe escapes.
//
// Live voice runs on-device AI models (Whisper / Kokoro / smart-turn) via
// transformers.js + onnxruntime-web: the weights download from the Hugging Face
// hub, the ort runtime instantiates WebAssembly (needs 'wasm-unsafe-eval') and
// spins up blob: workers/modules. So connect-src must allow the model hosts and
// blob:, and script/worker-src must allow blob:.
// ponytail: this widens the canvas-script exfiltration surface to the HF/jsdelivr
// hosts (not arbitrary). Acceptable pre-launch; to fully re-fence, proxy model
// downloads through a same-origin /api route with a host allowlist.
// VAD assets are vendored same-origin (public/vad); jsdelivr stays allowed only
// because transformers.js can fall back to it for its own ort wasm loader.
const MODEL_HOSTS = "https://huggingface.co https://*.huggingface.co https://*.hf.co https://cdn.jsdelivr.net";
// Live voice connects to the agent over a WebSocket. Desktop/dev: directly to the
// agent port on loopback, which the desktop app picks at launch, so any loopback
// port is allowed. A baked NEXT_PUBLIC_LIVE_WS_URL elsewhere stays allowed too.
const LOOPBACK_WS = "ws://localhost:* ws://127.0.0.1:*";
const LIVE_WS = (() => {
  const raw = process.env.NEXT_PUBLIC_LIVE_WS_URL || `ws://localhost:${process.env.AGENT_PORT || 8787}`;
  try { return new URL(raw).origin; } catch { return "ws://localhost:8787"; }
})();
// React's dev mode needs 'unsafe-eval' (callstack reconstruction); prod never
// does. Add it in development only so the strict prod CSP stays tight.
const DEV_EVAL = process.env.NODE_ENV !== "production" ? " 'unsafe-eval'" : "";
// Hosted (the public website) adds exactly one guest: Google Identity Services,
// whose button is an accounts.google.com iframe + script. Local/desktop builds
// never load it and keep frame-src shut.
const HOSTED = (process.env.ALICE_PROFILE ?? process.env.NEXT_PUBLIC_PROFILE ?? "").trim() === "hosted";
const GOOGLE = "https://accounts.google.com";
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob: https://raw.githubusercontent.com",
  "media-src 'self' blob:",
  `connect-src 'self' blob: data: ${LOOPBACK_WS} ${LIVE_WS} ${MODEL_HOSTS}${HOSTED ? ` ${GOOGLE}` : ""}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  HOSTED ? `frame-src ${GOOGLE}` : "frame-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  // onnxruntime-web + vad-web load their wasm-loader scripts from jsdelivr.
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${DEV_EVAL} blob: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com${HOSTED ? ` ${GOOGLE}` : ""}`,
].join("; ");

const config: NextConfig = {
  // Self-contained server output for the Electron desktop build.
  output: "standalone",
  // The UI uses no next/image, so skip Next's image optimizer — that drops the
  // native `sharp` dep, which (a) is arch-specific and blocks the universal macOS
  // build and (b) just bloats the bundle here.
  images: { unoptimized: true },
  // Transpile our workspace TS packages; keep native deps out of the bundle.
  transpilePackages: ["@companion/db", "@companion/shared", "@companion/harness", "@companion/flow-store"],
  // Pin the workspace root so file tracing is deterministic in the monorepo.
  turbopack: { root: join(import.meta.dirname, "..", "..") },
  outputFileTracingRoot: join(import.meta.dirname, "..", ".."),
  async headers() {
    // Cross-origin isolation is what lets onnxruntime-web run its threaded wasm
    // build on every browser (iPhone Safari included): without it there is no
    // SharedArrayBuffer, and the voice engine downloads its models and then
    // cannot start. same-origin-allow-popups keeps Google sign-in's popup
    // working; require-corp is satisfied because every asset we load is ours.
    // The desktop app already has what it needs (Electron), so isolation is
    // added on the hosted site only: there the browser is a visitor's, and
    // iPhone Safari refuses the threaded wasm without it.
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: CSP },
        ...(HOSTED ? [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
          { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
        ] : []),
      ],
    }];
  },
};

export default config;
