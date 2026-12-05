// Render an HTML page to a 1024x1024 PNG via headless Chromium + CDP (no deps).
// Own implementation: drives Chrome over its DevTools WebSocket, navigates to the
// local file, waits for the page to settle, then captures a PNG screenshot.
import { spawn } from "node:child_process";
import { writeFileSync, existsSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const CHROME = "/opt/meta-chromium/chrome";
const POLICY = "/var/lib/hatch-browser/rootfs-base/usr/share/hatch/chromium/webgl-allowed-domains.txt";
const POLICY_SHA = "8097045f0459c96c4cdc76e3a1af4e0f43f640b4b59c43d6db35e3641c0264c6";
const PORT = 9333;

const htmlPath = process.argv[2] ?? "news.html";
const outPath = process.argv[3] ?? "entry.png";
const pageUrl = `file://${process.cwd()}/${htmlPath}`;

const chrome = spawn(CHROME, [
  "--headless",
  "--disable-gpu",
  "--no-sandbox",
  "--hide-scrollbars",
  `--hatch-webgl-allowed-domains-file=${POLICY}`,
  `--hatch-webgl-allowed-domains-sha256=${POLICY_SHA}`,
  "--user-data-dir=/tmp/chrome-news-1204",
  `--remote-debugging-port=${PORT}`,
  "--window-size=1024,1024",
  "--force-device-scale-factor=1",
  "about:blank",
], { stdio: "ignore" });

async function waitForDebugger() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (r.ok) return (await r.json()).webSocketDebuggerUrl;
    } catch { /* still starting */ }
    await sleep(250);
  }
  throw new Error("chrome devtools never came up");
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.waiters = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined && this.waiters.has(msg.id)) {
        const done = this.waiters.get(msg.id);
        this.waiters.delete(msg.id);
        msg.error ? done.reject(new Error(JSON.stringify(msg.error))) : done.resolve(msg.result);
      }
    };
  }
  call(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.waiters.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

let exitCode = 0;
try {
  const wsUrl = await waitForDebugger();
  const ws = new WebSocket(wsUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  const cdp = new Cdp(ws);

  const target = await cdp.call("Target.createTarget", { url: "about:blank" });
  const attached = await cdp.call("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;
  const send = (method, params = {}) => cdp.call(method, params, sessionId);

  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1024, height: 1024, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: pageUrl });
  await sleep(1800);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(outPath, Buffer.from(shot.data, "base64"));
  const { size } = statSync(outPath);
  console.log(`wrote ${outPath} (${size} bytes)`);
  ws.close();
} catch (err) {
  console.error("FAILED:", err.message);
  exitCode = 1;
} finally {
  chrome.kill("SIGKILL");
}
process.exit(exitCode);
