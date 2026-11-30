import { createRequire } from "node:module";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

/** Package version (read from package.json, which sits one level above src/ and dist/). */
export const VERSION: string = pkg.version;
