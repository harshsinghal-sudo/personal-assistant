// Starts the renderer's dev server, then Electron pointed at it.
//   npm run dev
import { spawn } from "node:child_process";
import electron from "electron";
import { createServer } from "vite";

const server = await createServer({ configFile: new URL("../vite.config.mts", import.meta.url).pathname });
await server.listen();
const url = server.resolvedUrls.local[0].replace(/\/$/, "");
const child = spawn(electron, ["."], {
  stdio: "inherit",
  env: { ...process.env, ASSISTANT_DEV_URL: url },
});
child.on("exit", async (code) => {
  await server.close();
  process.exit(code ?? 0);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
