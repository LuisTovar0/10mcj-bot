import {unwatchFile, watchFile} from "node:fs";

const shutdown = new AbortController();
const spawnOptions = {stdin: "inherit", stdout: "inherit", stderr: "inherit", signal: shutdown.signal};

function handleSignal(signal) {
  process.exitCode = signal === "SIGINT" ? 130 : 143;
  shutdown.abort();
}

async function watchBot() {
  let bot;
  let restart = false;

  function restartOnEnvChange(current, previous) {
    // watchFile also reports a missing file when it starts.
    if (current.nlink === 0 && previous.nlink === 0) return;
    if (restart || shutdown.signal.aborted) return;

    restart = true;
    bot.kill();
  }

  watchFile(".env", {interval: 250}, restartOnEnvChange);
  try {
    let exitCode;
    do {
      restart = false;
      // The launcher skips .env loading so each new bot can load the current values.
      bot = Bun.spawn([process.execPath, "--watch", "build/app.js"], spawnOptions);
      exitCode = await bot.exited;
    } while (restart && !shutdown.signal.aborted);
    return exitCode;
  } finally {
    unwatchFile(".env", restartOnEnvChange);
  }
}

process.once("SIGINT", handleSignal);
process.once("SIGTERM", handleSignal);

let compiler;
let botWatcher;
try {
  compiler = Bun.spawn([process.execPath, "--no-orphans", "--bun", "run", "tsc", "--watch",
    "--preserveWatchOutput"], spawnOptions);
  botWatcher = watchBot();
  const exitCode = await Promise.race([compiler.exited, botWatcher]);
  process.exitCode ??= exitCode;
} finally {
  shutdown.abort();
  await Promise.allSettled([compiler?.exited, botWatcher]);
}
