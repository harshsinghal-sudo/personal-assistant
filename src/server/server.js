// Runs the assistant as a web app for a few people.
//   npm run server:setup -- jai     (once per person: prints their passcode)
//   npm run server                  (then open http://localhost:8787)

const { version } = require("../../package.json");
const { readConfig, ConfigError } = require("./config");
const { createServer } = require("./app");

// To the console, which the host keeps. Never given secrets, tokens or message text.
function log(message, meta) {
  process.stdout.write(`${new Date().toISOString()} ${message}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`);
}

function main() {
  let config;
  try {
    config = readConfig();
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    process.exit(1);
  }
  const app = createServer({ config, log, version });

  // As in the Mac app, a background task that failed is noted and the rest goes on.
  process.on("unhandledRejection", (error) => log("Unhandled", { error: String(error?.message ?? error).slice(0, 300) }));
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      log("Stopping");
      app.stop();
      process.exit(0);
    });
  }
  app.server.on("error", (error) => {
    console.error(error.code === "EADDRINUSE" ? `Port ${config.port} is taken. Set PORT to another one.` : error.message);
    process.exit(1);
  });
  app.server.listen(config.port, config.host, () => {
    log("Started", { url: config.url.origin, people: config.people.length, timeZone: config.timeZone, connect: Object.keys(config.connectApps) });
    if (!config.url.local && config.timeZone === "UTC") log("TZ isn't set, so dates are counted in UTC. Set it to yours, like Asia/Kolkata.");
    app.start();
  });
}

main();
