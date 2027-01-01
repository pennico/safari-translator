// The whole suite, one script after another (each starts its own browser): unit checks, the model list's content
// signature, the acceptance checks,
// the page, engine/background and popup checks, and the engine in WebKit.
// usage: ./run.sh all.mjs [--no-webkit]   (--no-webkit: Chromium only, for a machine without Playwright's WebKit)
// Exit code 0 = every script passed. Each script's results are in out/.
import { spawnSync } from "node:child_process";
import { HERE } from "./lib.mjs";

const noWebkit = process.argv.includes("--no-webkit");
const scripts = [["unit.mjs"], ["test-signature.mjs"], ["test.mjs"], ["test-page.mjs"], ["test-engine.mjs", ...(noWebkit ? ["--no-webkit"] : [])], ["test-popup.mjs"]];
if (!noWebkit) scripts.push(["webkit-engine.mjs"]);
const summary = [];
for (const args of scripts) {
  const t0 = Date.now();
  console.log(`\n=== ${args.join(" ")}`);
  const r = spawnSync(process.execPath, args, { cwd: HERE, stdio: "inherit" });
  summary.push(`${r.status === 0 ? "ok  " : "FAIL"}  ${args.join(" ")}  (${Math.round((Date.now() - t0) / 1000)} s)`);
}
console.log(`\n${summary.join("\n")}`);
process.exit(summary.some((l) => l.startsWith("FAIL")) ? 1 : 0);
