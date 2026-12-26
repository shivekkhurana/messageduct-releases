// Smoke test for the Windows build, run by the releases repository's "Windows smoke test" workflow.
// Usage: node smoke.mjs "<path to Message Duct.exe>" <screenshot dir>
// It launches the packaged app with isolated user data and a fake Telegram, so it never contacts a
// messaging service, then checks the window, the bundled wacli, a Telegram connection, pictures and the MCP endpoint.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { _electron as electron } from "playwright-core";

const [executable, screenshots = "screenshots"] = process.argv.slice(2);
if (!executable) throw new Error("Pass the path to Message Duct.exe.");
mkdirSync(screenshots, { recursive: true });

const profile = mkdtempSync(path.join(tmpdir(), "messageduct-smoke-"));
const fake = path.join(profile, "fake-telegram");
const step = message => console.log(`smoke: ${message}`);

step("wacli.exe runs");
const resources = path.join(path.dirname(executable), "resources");
console.log(execFileSync(path.join(resources, "whatsapp", "wacli.exe"), ["--version"], { encoding: "utf8", timeout: 30000 }).trim());

step("the app starts");
const app = await electron.launch({
  executablePath: executable,
  env: { ...process.env, MESSAGEDUCT_TEST_USER_DATA: profile, MESSAGEDUCT_TEST_TELEGRAM_FAKE: fake },
  timeout: 90000,
});
const page = await app.firstWindow({ timeout: 90000 });
const shot = name => page.screenshot({ path: path.join(screenshots, `${name}.png`) });
try {
  page.setDefaultTimeout(30000);
  app.process().stderr?.on("data", data => process.stderr.write(data));

  step("Connections lists WhatsApp and Telegram, and no iMessage");
  await page.getByRole("button", { name: "Telegram Connect", exact: true }).waitFor();
  await page.getByRole("button", { name: "WhatsApp Connect", exact: true }).waitFor();
  assert.equal(await page.getByText("iMessage").count(), 0, "iMessage must not appear on Windows");
  await shot("1-connections");

  step("Telegram connects with the fake service");
  await page.getByRole("button", { name: "Telegram Connect", exact: true }).click();
  await page.getByRole("heading", { name: "Connect Telegram" }).waitFor();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("heading", { name: "Scan with your phone" }).waitFor();
  await shot("2-telegram-link");
  mkdirSync(fake, { recursive: true });
  writeFileSync(path.join(fake, "scanned"), "");
  await page.getByRole("heading", { name: "Telegram is ready" }).waitFor();
  await page.getByText("See you at lunch!").waitFor();
  await shot("3-telegram-preview");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("heading", { name: "Add Message Duct to your agent" }).waitFor();
  await shot("4-agent-setup");

  step("the MCP endpoint serves Telegram and Message Duct tools");
  let id = 0;
  const rpc = async (method, params = {}) => {
    const response = await fetch("http://127.0.0.1:43110/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    assert.equal(response.status, 200, `${method} returned HTTP ${response.status}`);
    const body = await response.json();
    assert.ok(!body.error, `${method}: ${JSON.stringify(body.error)}`);
    return body.result;
  };
  const tool = async (name, args = {}) => {
    const result = await rpc("tools/call", { name, arguments: args });
    assert.ok(!result.isError, `${name}: ${JSON.stringify(result.content)}`);
    return result.content;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1.0.0" } });
  const names = (await rpc("tools/list")).tools.map(t => t.name);
  for (const name of ["messageduct_get_version", "messageduct_list_connections", "telegram_list_chats", "telegram_get_image", "telegram_send_file", "telegram_download_file"]) {
    assert.ok(names.includes(name), `missing tool ${name}`);
  }
  assert.ok(!names.some(name => name.startsWith("imessage_") || name.startsWith("whatsapp_")), `unexpected tools: ${names}`);
  const { connections } = JSON.parse((await tool("messageduct_list_connections"))[0].text);
  assert.deepEqual(connections.map(c => [c.service, c.status]), [["whatsapp", "disconnected"], ["telegram", "connected"]]);

  step("pictures convert to JPEG on Windows");
  const picture = await tool("telegram_get_image", { chatId: -1002, messageId: 2 });
  assert.equal(picture[1].mimeType, "image/jpeg");
  assert.deepEqual([...Buffer.from(picture[1].data, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff]);

  step("a folder is sent as one zip on Windows");
  const outbox = path.join(profile, "Message Duct Outbox");
  mkdirSync(path.join(outbox, "Trip", "days"), { recursive: true });
  writeFileSync(path.join(outbox, "Trip", "days", "plan.txt"), "plan");
  const sent = JSON.parse((await tool("telegram_send_file", { to: "me", file: "Trip" }))[0].text);
  assert.deepEqual(sent, { sent: true, id: 6, file: "Trip.zip" });
  const unpacked = path.join(profile, "unpacked");
  writeFileSync(path.join(profile, "sent.zip"), readFileSync(path.join(fake, "sent-file")));
  // PowerShell 7, as the runner uses: started from it, Windows PowerShell loads the wrong Archive module.
  execFileSync("pwsh", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${path.join(profile, "sent.zip")}' -DestinationPath '${unpacked}'`], { timeout: 60000 });
  assert.equal(readFileSync(path.join(unpacked, "Trip", "days", "plan.txt"), "utf8"), "plan");

  step("an attachment is saved with the Mark of the Web");
  const saved = JSON.parse((await tool("telegram_download_file", { chatId: 1001, messageId: 1 }))[0].text);
  assert.deepEqual([saved.saved, saved.name, saved.size, saved.quarantined], [true, "notes.txt", 12, true]);
  assert.equal(saved.path, path.join(profile, "Message Duct Downloads", "notes.txt"));
  assert.equal(readFileSync(saved.path, "utf8"), "fixture file");
  assert.match(readFileSync(`${saved.path}:Zone.Identifier`, "utf8"), /ZoneId=3/);
  const second = JSON.parse((await tool("telegram_download_file", { chatId: 1001, messageId: 1 }))[0].text);
  assert.equal(second.name, "notes (2).txt");
  assert.ok(existsSync(saved.path));

  step("setup finishes on Connections");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("heading", { name: "Try it out" }).waitFor();
  await shot("5-try-it");
  await page.getByRole("button", { name: "Done" }).click();
  await page.getByRole("region", { name: "Connected", exact: true }).getByRole("button", { name: "Telegram" }).waitFor();
  await shot("6-connected");

  step("Settings shows the Outbox and Downloads without macOS permissions");
  await page.getByRole("link", { name: "Settings" }).first().click();
  for (const name of ["Outbox", "Downloads"]) {
    await page.getByRole("region", { name }).getByRole("button", { name: "Open in File Explorer" }).waitFor();
  }
  assert.equal(await page.getByText("Full Disk Access").count(), 0);
  await shot("7-settings");
  step("passed");
} catch (error) {
  await shot("failure").catch(() => {});
  throw error;
} finally {
  await app.close().catch(() => {});
}
