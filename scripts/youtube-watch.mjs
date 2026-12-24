#!/usr/bin/env node
// Compatibility entry point. The canonical script ships inside the youtube-watch
// skill so the packaged agent can run it too; see
// services/agent/skills/youtube-watch/scripts/youtube-watch.mjs.
import { runCli } from "../services/agent/skills/youtube-watch/scripts/youtube-watch.mjs";

void runCli(process.argv.slice(2));
