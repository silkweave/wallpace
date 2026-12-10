#!/usr/bin/env node
// Launcher for `npx wallpace`: wallpace runs on Bun (built-in SQLite and YAML), so hand over to it.
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const bun = process.env.WALLPACE_BUN || "bun";

if (spawnSync(bun, ["--version"], { stdio: "ignore" }).status !== 0) {
  process.stderr.write(
    "wallpace needs Bun (https://bun.sh), which was not found on your PATH.\n\n" +
      "Install it with one of:\n" +
      "  curl -fsSL https://bun.sh/install | bash\n" +
      "  brew install oven-sh/bun/bun\n\n" +
      "Then open a new terminal and run `npx wallpace setup` again.\n",
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const child = spawn(bun, [cli, ...(args.length ? args : ["setup"])], { stdio: "inherit" });
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
child.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
