import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Harness } from "../src/harness/harness.ts";
import { CLI_ENTRY, messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/**
 * Switching an agent's model mid-session (docs/spec.md 4.11): the next message runs on the new
 * model in the same harness session, and a turn already under way is never interrupted.
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

interface OpenCall {
  model: string | undefined;
  resume: string | undefined;
}

/** Record the options every harness session opens with, over the rig's scripted runtime. */
const recordingHarness = (opens: OpenCall[]): ((h: Harness) => Harness) => {
  return (h) => ({
    ...h,
    open: async (options, events) => {
      opens.push({ model: options.model ?? undefined, resume: options.resume ?? undefined });
      return h.open(options, events);
    },
  });
};

/** The owner's CLI, run outside any agent session, against the rig's Mingle. */
function adminCli(r: Rig, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  writeFileSync(join(r.home, "runtime.json"), JSON.stringify({ url: r.url, adminToken: r.mingle.adminToken }));
  const clean = { ...process.env };
  delete clean.MINGLE_TOKEN;
  delete clean.MINGLE_API;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI_ENTRY, ...args],
      { env: { ...clean, MINGLE_HOME: r.home } },
      (error, stdout, stderr) =>
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

describe("switching an agent's model mid-session", () => {
  it("switches from the CLI, keeps the session, and returns to the harness default", async () => {
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const r = current;
    await until(() => r.mingle.store.agent(r.agentId)?.sessionId);
    const original = r.mingle.store.agent(r.agentId)?.sessionId;
    const slug = r.mingle.store.agent(r.agentId)?.slug as string;

    const switched = await adminCli(r, ["agent", "model", slug, "sonnet"]);
    expect(switched.code, switched.stderr).toBe(0);
    expect(switched.stdout).toContain("model set to sonnet");
    expect(r.mingle.store.agent(r.agentId)?.model).toBe("sonnet");
    expect(r.mingle.store.agent(r.agentId)?.sessionId).toBe(original);
    expect(opens).toHaveLength(2);
    expect(opens[1]).toEqual({ model: "sonnet", resume: original });

    r.channel.receive({ text: "hello" });
    await until(() => models.length === 1);
    expect(models[0]).toBe("sonnet");
    await until(() => r.mingle.store.agent(r.agentId)?.status === "idle");
    expect(opens).toHaveLength(2); // the next turn reused the reopened session

    const reset = await adminCli(r, ["agent", "model", slug, "default"]);
    expect(reset.code, reset.stderr).toBe(0);
    expect(reset.stdout).toContain("harness default");
    expect(r.mingle.store.agent(r.agentId)?.model).toBeNull();
    expect(opens).toHaveLength(3);
    expect(opens[2]).toEqual({ model: undefined, resume: original });

    r.channel.receive({ text: "again" });
    await until(() => models.length === 2);
    expect(models[1]).toBeUndefined();

    const missing = await adminCli(r, ["agent", "model", slug]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("model_required");
  });

  it("does not interrupt a running turn and applies the last change from the next message", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        if (models.length === 1) {
          started.resolve();
          await release.promise;
        }
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const { mingle, agentId, channel, admin } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    channel.receive({ text: "first" });
    await started.promise;
    // Two changes while the turn is running: the turn is left alone and only one reopen follows.
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "sonnet" })).status).toBe(200);
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "opus" })).status).toBe(200);
    expect(mingle.store.agent(agentId)?.model).toBe("opus");
    expect(mingle.store.agent(agentId)?.status).toBe("thinking");
    expect(opens).toHaveLength(1);

    release.resolve();
    await until(() => channel.sent.length === 1);
    await until(() => opens.length === 2);
    expect(opens[1]).toEqual({ model: "opus", resume: original });

    channel.receive({ text: "second" });
    await until(() => models.length === 2);
    expect(models).toEqual([undefined, "opus"]);
    expect(mingle.store.agent(agentId)?.sessionId).toBe(original);
  });

  it("saves the model of a paused agent and opens the same session with it on resume", async () => {
    const opens: OpenCall[] = [];
    const models: (string | undefined)[] = [];
    current = await rig(
      async (t) => {
        models.push(t.options.model);
        for (const id of messageIds(t.input))
          await runCli(t.options.env as Record<string, string>, ["message", "reply", id], "ok");
      },
      { wrap: recordingHarness(opens) },
    );
    const { mingle, agentId, channel, admin } = current;
    await until(() => mingle.store.agent(agentId)?.sessionId);
    const original = mingle.store.agent(agentId)?.sessionId;

    expect((await admin("POST", `/v1/admin/agents/${agentId}/pause`)).status).toBe(200);
    expect((await admin("PATCH", `/v1/admin/agents/${agentId}`, { model: "haiku" })).status).toBe(200);
    expect(mingle.store.agent(agentId)?.model).toBe("haiku");
    expect(mingle.store.agent(agentId)?.sessionId).toBe(original);
    expect(opens).toHaveLength(1); // nothing opens while it is paused

    expect((await admin("POST", `/v1/admin/agents/${agentId}/resume`)).status).toBe(200);
    await until(() => opens.length === 2);
    expect(opens[1]).toEqual({ model: "haiku", resume: original });

    channel.receive({ text: "hello" });
    await until(() => models.length === 1);
    expect(models[0]).toBe("haiku");
  });
});
