import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_ENTRY, messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

function adminCli(r: Rig, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  writeFileSync(join(r.home, "runtime.json"), JSON.stringify({ url: r.url, adminToken: r.mingle.adminToken }));
  const clean = { ...process.env };
  delete clean.MINGLE_TOKEN;
  delete clean.MINGLE_URL;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_ENTRY, ...args],
      { env: { ...clean, MINGLE_HOME: r.home } },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

describe("Bot pool and 1:1 dynamic rebinding", () => {
  it("supports unbinding, rebinding to another agent, and routing new messages to the new owner", async () => {
    const replies: { agent: string; text: string }[] = [];
    current = await rig(async (t) => {
      const env = t.options.env as Record<string, string>;
      const who = JSON.parse((await runCli(env, ["whoami", "--json"])).stdout) as { name: string };
      for (const id of messageIds(t.input)) {
        replies.push({ agent: who.name, text: t.input });
        await runCli(env, ["message", "reply", id], `from ${who.name}`);
      }
    });
    const r = current;
    const { mingle, channel, admin } = r;
    const agentA = mingle.store.agent(r.agentId);
    const bot = mingle.store.connections(r.agentId).find((c) => c.platform === "telegram");
    if (!agentA || !bot) throw new Error("expected agent and telegram bot");

    // Create a second agent B with no IM bot initially.
    const created = await admin("POST", "/v1/admin/agents", {
      name: "Bob",
      harness: agentA.harness,
      role: "You are Bob.",
    });
    expect(created.status).toBe(200);
    const agentB = created.json as { id: string; slug: string };

    // Message 1 goes to Agent A.
    channel.receive({ text: "hello first" });
    await until(() => channel.sent.length === 1);
    expect(channel.sent[0]?.text).toBe("from Alex");

    // Unbind the bot into the pool: inbound message is stored but wakes nobody.
    const unbound = await admin("POST", `/v1/admin/connections/${bot.id}/unbind`);
    expect(unbound.status).toBe(200);
    expect((unbound.json as { agentId: string | null }).agentId).toBeNull();

    const pool = await admin("GET", "/v1/admin/connections?unbound=1");
    expect(pool.status).toBe(200);
    expect((pool.json as { connections: { id: string }[] }).connections.map((c) => c.id)).toEqual([bot.id]);

    channel.receive({ text: "while unbound" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(channel.sent).toHaveLength(1); // nobody woke up

    // Bind the bot to Agent B: new messages route to Bob, and Bob sees the bot's chats.
    const bound = await admin("POST", `/v1/admin/connections/${bot.id}/bind`, { agentId: agentB.id });
    expect(bound.status).toBe(200);
    expect((bound.json as { agentId: string | null }).agentId).toBe(agentB.id);
    expect(mingle.store.agentChats(agentB.id).length).toBeGreaterThan(0);

    channel.receive({ text: "hello second" });
    await until(() => channel.sent.length === 2);
    expect(channel.sent[1]?.text).toBe("from Bob");
    expect(replies.map((entry) => entry.agent)).toEqual(["Alex", "Bob"]);
  });

  it("recycles external bots back to the pool when deleting an agent unless removeConnections=1", async () => {
    current = await rig(async (t) => {
      for (const id of messageIds(t.input)) {
        await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      }
    });
    const { mingle, agentId, admin } = current;
    const bot = mingle.store.connections(agentId).find((c) => c.platform === "telegram");
    if (!bot) throw new Error("expected telegram bot");

    const del = await admin("DELETE", `/v1/admin/agents/${agentId}`);
    expect(del.status).toBe(200);

    // Bot connection stays in the unbound pool with credentials intact.
    const remaining = mingle.store.connection(bot.id);
    expect(remaining).toBeDefined();
    expect(remaining?.agentId).toBeNull();
    expect(mingle.store.unboundConnections("telegram").map((c) => c.id)).toEqual([bot.id]);
  });

  it("supports mingle bot list, unbind, and bind via the owner CLI", async () => {
    current = await rig(async () => {});
    const r = current;
    const bot = r.mingle.store.connections(r.agentId).find((c) => c.platform === "telegram");
    const agentA = r.mingle.store.agent(r.agentId);
    if (!bot || !agentA) throw new Error("expected agent and telegram bot");
    const created = await r.admin("POST", "/v1/admin/agents", {
      name: "Coder",
      harness: agentA.harness,
      role: "You write code.",
    });
    const coder = created.json as { id: string; slug: string };

    const listed = await adminCli(r, ["bot", "list"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(bot.id);
    expect(listed.stdout).toContain("Alex");

    const unbound = await adminCli(r, ["bot", "unbind", bot.id]);
    expect(unbound.code, unbound.stderr).toBe(0);
    expect(unbound.stdout).toContain("unbound");

    const pool = await adminCli(r, ["bot", "list", "--unbound"]);
    expect(pool.code, pool.stderr).toBe(0);
    expect(pool.stdout).toContain(bot.id);
    expect(pool.stdout).toContain("(unbound)");

    const bound = await adminCli(r, ["bot", "bind", bot.id, coder.slug]);
    expect(bound.code, bound.stderr).toBe(0);
    expect(bound.stdout).toContain("Coder");
    expect(r.mingle.store.connection(bot.id)?.agentId).toBe(coder.id);
  });
});
