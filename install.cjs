"use strict";

// deep-mem installer — sets up auto-memory for Claude Code
// Usage: node install.cjs

const { join, dirname } = require("node:path");
const { homedir } = require("node:os");
const { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } = require("node:fs");
const readline = require("node:readline");

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
function ask(q) { return new Promise(r => rl.question(q, r)); }

async function main() {
  console.log("\n  deep-mem installer\n");
  console.log("  Zero-dependency auto-memory for Claude Code");
  console.log("  Supports DeepSeek, Anthropic, or any Anthropic-compatible API\n");

  // ── Collect settings ──────────────────────────────────────────────

  let apiKey = await ask("  API Key (DeepSeek/Anthropic): ");
  apiKey = apiKey.trim();

  console.log("\n  API Provider:");
  console.log("    [1] DeepSeek (default)");
  console.log("    [2] Anthropic");
  console.log("    [3] Custom (Anthropic-compatible)");
  const provider = await ask("  Choose [1-3]: ");
  const choice = provider.trim() || "1";

  let baseUrl, defaultModel;
  if (choice === "2") {
    baseUrl = "https://api.anthropic.com";
    defaultModel = "claude-sonnet-4-6";
  } else if (choice === "3") {
    baseUrl = await ask("  Base URL: ") || "https://api.deepseek.com/anthropic";
    defaultModel = await ask("  Model name: ") || "deepseek-v4-pro";
  } else {
    baseUrl = "https://api.deepseek.com/anthropic";
    defaultModel = "deepseek-v4-pro";
  }

  const model = (await ask(`  Model [${defaultModel}]: `)).trim() || defaultModel;
  const port = (await ask("  Port [37779]: ")).trim() || "37779";

  // ── Preview ────────────────────────────────────────────────────────

  console.log("\n  Configuration:");
  console.log(`    API:     ${baseUrl}`);
  console.log(`    Model:   ${model}`);
  console.log(`    Port:    ${port}`);
  console.log(`    Key:     ${apiKey.slice(0, 10)}...`);

  const confirm = await ask("\n  Continue? [Y/n]: ");
  if (confirm.toLowerCase() === "n") {
    console.log("  Cancelled.");
    rl.close();
    return;
  }

  // ── Setup directories ─────────────────────────────────────────────

  const dataDir = join(homedir(), ".deep-mem");
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });

  // Write config
  const config = { apiKey, baseUrl, model, port };
  writeFileSync(join(dataDir, "config.json"), JSON.stringify(config, null, 2), "utf-8");
  console.log("  Wrote config.json");

  // Copy worker
  const srcWorker = join(__dirname, "memory-worker.cjs");
  const dstWorker = join(dataDir, "memory-worker.cjs");
  copyFileSync(srcWorker, dstWorker);
  console.log("  Copied memory-worker.cjs");

  // ── Add hooks to Claude Code settings ─────────────────────────────

  const ccSettingsPath = join(homedir(), ".claude", "settings.json");
  let ccSettings = {};
  if (existsSync(ccSettingsPath)) {
    try { ccSettings = JSON.parse(readFileSync(ccSettingsPath, "utf-8")); } catch {}
  }
  if (!ccSettings.hooks) ccSettings.hooks = {};

  // Hook command (cross-platform: use node directly)
  const hookCmd = `_S="${dstWorker.replace(/\\/g, "/")}"; command -v cygpath >/dev/null 2>&1 && _S=$(cygpath -w "$_S" 2>/dev/null); node "$_S" --ingest`;
  const contextCmd = `_S="${dstWorker.replace(/\\/g, "/")}"; command -v cygpath >/dev/null 2>&1 && _S=$(cygpath -w "$_S" 2>/dev/null); node "$_S" --context-write`;

  // Only add if not already present
  const hasHook = JSON.stringify(ccSettings).includes("deep-mem");
  if (!hasHook) {
    ccSettings.hooks.SessionStart = ccSettings.hooks.SessionStart || [];
    ccSettings.hooks.SessionStart.push({
      matcher: "startup|clear|compact",
      hooks: [{ type: "command", shell: "bash", command: contextCmd, timeout: 15 }]
    });

    ccSettings.hooks.PostToolUse = ccSettings.hooks.PostToolUse || [];
    ccSettings.hooks.PostToolUse.push({
      matcher: "*",
      hooks: [{ type: "command", shell: "bash", command: hookCmd, timeout: 10 }]
    });

    ccSettings.hooks.Stop = ccSettings.hooks.Stop || [];
    ccSettings.hooks.Stop.push({
      hooks: [{ type: "command", shell: "bash", command: hookCmd, timeout: 10 }]
    });

    writeFileSync(ccSettingsPath, JSON.stringify(ccSettings, null, 2), "utf-8");
    console.log("  Added hooks to Claude Code settings");
  } else {
    console.log("  Hooks already configured (skipped)");
  }

  // ── Start daemon ──────────────────────────────────────────────────

  console.log("  Starting daemon...");
  const { spawn } = require("node:child_process");
  const env = { ...process.env, ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: model };
  const child = spawn(process.execPath, [dstWorker], { detached: true, stdio: "ignore", env });
  child.unref();

  await new Promise(r => setTimeout(r, 3000));

  // Verify
  try {
    const resp = await fetch(`http://localhost:${port}/api/stats`);
    const stats = await resp.json();
    console.log(`\n  Done! deep-mem is running on http://localhost:${port}`);
    console.log(`  View memories: http://localhost:${port}`);
    console.log(`  Observations in DB: ${stats.observations}\n`);
  } catch {
    console.log(`\n  Installed! Start manually: node "${dstWorker}"\n`);
  }

  rl.close();
}

main().catch(e => { console.error(e); rl.close(); });
