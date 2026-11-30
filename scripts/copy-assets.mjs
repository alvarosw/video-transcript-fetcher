// Copies non-TS runtime assets (Riva .proto files) into dist/ after tsc.
import { chmodSync, cpSync } from "node:fs";

cpSync("src/adapters/transcribers/nvidia/proto", "dist/adapters/transcribers/nvidia/proto", {
  recursive: true,
});
chmodSync("dist/cli.js", 0o755);
