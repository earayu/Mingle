import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import { messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/**
 * Whether someone got an answer is judged per conversation turn, not per bubble (MING-311,
 * docs/spec.md 4.3): a bot waits on no reply, and speaking to a person in their chat answers what
 * they sent before; a line that `task tell` hands a message to takes that person's run with it.
 * `whoami` and `task list` say where each line is, with its latest progress.
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const nudged = (r: Rig) => r.turns.filter((t) => t.input.startsWith("[mingle] Not answered yet"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bob = { id: "b9", name: "Bob", isBot: true };

describe("answered per conversation turn", () => {
  it("lets a bot's message the turn left alone go quietly: no reminder, never unanswered", async () => {
    current = await rig(async () => {}, { live: true });
    const { channel, mingle, agentId } = current;
    const ask = channel.receive({ text: "@alex deploy done", sender: bob, mentioned: true });
    await until(() => channel.lives[0]?.final);
    expect(channel.lives[0]?.final).toBe("*Read; no reply needed.*");
    await sleep(300);
    expect(current.turns).toHaveLength(1);
    expect(nudged(current)).toEqual([]);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    expect(mingle.store.messageByPlatformId(chat, ask.platformId)?.state).toBe("ignored");
    expect(mingle.store.awaitingReply(agentId)).toEqual([]);
  });

  it("still reminds about a person's message in the same turn as a bot's", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    const fromBot = channel.receive({ text: "@alex build is green", sender: bob, mentioned: true });
    const person = channel.receive({ text: "@alex can you ship it?" });
    await until(() => nudged(current as Rig).length === 1);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    const id = (p: { platformId: string }) => mingle.store.messageByPlatformId(chat, p.platformId)?.id as string;
    expect(nudged(current)[0]?.input).toContain(id(person));
    expect(nudged(current)[0]?.input).not.toContain(id(fromBot));
    expect(mingle.store.message(id(fromBot))?.state).toBe("ignored");
  });

  it("counts speaking to that person in the chat as their answer, and reminds only about someone it did not answer", async () => {
    // Zhang San asks, Li Si asks, Zhang San adds a line; the agent answers Zhang San's first only.
    current = await rig(async (t) => {
      if (t.input.startsWith("[mingle]")) return;
      const [first] = messageIds(t.input);
      await runCli(env(t), ["message", "reply", first as string], "On it.");
    });
    const { channel, mingle, agentId } = current;
    const first = channel.receive({ text: "@alex book the hut" });
    const other = channel.receive({
      text: "@alex is the trail open?",
      sender: { id: "u2", name: "Li Si", isBot: false },
    });
    const later = channel.receive({ text: "@alex for Saturday" });
    await until(() => nudged(current as Rig).length === 1);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    const id = (p: { platformId: string }) => mingle.store.messageByPlatformId(chat, p.platformId)?.id as string;
    expect(current.turns[0]?.input).toContain(id(later));
    // Said to Zhang San after "for Saturday": answered, no reminder. Li Si was not answered.
    expect(mingle.store.message(id(first))?.state).toBe("replied");
    expect(mingle.store.message(id(later))?.state).toBe("replied");
    expect(nudged(current)[0]?.input).toContain(id(other));
    expect(nudged(current)[0]?.input).not.toContain(id(later));
  });

  it("does not count a line's own words in the chat as the main session answering", async () => {
    current = await rig(async () => {});
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@alex hello" });
    await until(() => mingle.store.agentChats(agentId)[0]);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    const task = mingle.store.createLineTask({ agentId, title: "t", fromMessage: null, fromChat: chat, brief: "b" });
    const progress = mingle.store.insertOutbound({
      chatId: chat,
      body: "step 2 of 5",
      replyTo: null,
      lineTaskId: task.id,
    });
    mingle.store.setOutboundResult(progress.id, "sent", "p1");
    expect(mingle.store.spokeSince(chat, 0)).toBe(false);
    const said = mingle.store.insertOutbound({ chatId: chat, body: "hi", replyTo: null });
    mingle.store.setOutboundResult(said.id, "sent", "p2");
    expect(mingle.store.spokeSince(chat, 0)).toBe(true);
  });

  it("hands what that person sent in a row to the line with one task tell, and the main session is not reminded", async () => {
    const line: string[] = [];
    let task = "";
    current = await rig(async (t) => {
      if (isLine(t)) {
        line.push(t.input);
        // Asks and waits, so it rests without being nudged on.
        if (t.input.includes("[task=")) await runCli(env(t), ["task", "wait", "the screenshots"]);
        return;
      }
      if (t.input.startsWith("[mingle]")) return;
      const [id] = messageIds(t.input);
      if (!task) {
        const run = await runCli(env(t), ["task", "run", "Fix the login", "--from", id as string, "--json"], "Fix it.");
        task = (JSON.parse(run.stdout) as { id: string }).id;
        await runCli(env(t), ["message", "reply", id as string], "On it.");
        return;
      }
      // A fresh message about that work, then two screenshots: one tell passes all three on.
      await runCli(env(t), ["task", "tell", task, "--from", id as string]);
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@alex the login is broken" });
    await until(() => task && mingle.store.taskById(task)?.waitingFor && !mingle.runtime(agentId)?.busy);
    const words = channel.receive({ text: "@alex it fails on Safari too" });
    const shots = [1, 2].map((i) => channel.receive({ text: `[screenshot ${i}]` }));
    await until(() => line.some((i) => i.includes("[screenshot 2]")));
    await until(() => !mingle.runtime(agentId)?.busy);
    await sleep(300);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    for (const p of [words, ...shots]) {
      const stored = mingle.store.messageByPlatformId(chat, p.platformId);
      expect(stored?.lineTaskId).toBe(task);
      expect(stored?.state).not.toBe("unanswered");
    }
    const told = line.find((i) => i.includes("it fails on Safari too")) as string;
    expect(told.indexOf("it fails on Safari too")).toBeLessThan(told.indexOf("[screenshot 1]"));
    expect(nudged(current)).toEqual([]);
  });
});

describe("where each line stands", () => {
  it("shows running, queued, waiting, paused and error with the latest progress in task list and whoami", async () => {
    let captured: Record<string, string> | undefined;
    current = await rig(async (t) => {
      captured ??= env(t);
      for (const id of messageIds(t.input)) await runCli(env(t), ["message", "reply", id], "ok");
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@alex hello" });
    const e = await until(() => captured);
    const chat = mingle.store.agentChats(agentId)[0]?.id as string;
    // Lines in each state, set straight in the store: the scheduler leaves tasks it did not start alone.
    const make = (title: string, patch: Parameters<typeof mingle.store.updateLine>[1]) => {
      const t = mingle.store.createLineTask({ agentId, title, fromMessage: null, fromChat: chat, brief: "b" });
      mingle.store.updateLine(t.id, patch);
      return t.id;
    };
    const running = make("Fix the login", { lineState: "running", progress: "Reproduced it on Safari 18" });
    const queued = make("Compare routes", { lineState: "queued" });
    const waiting = make("Ship 0.6", { lineState: "idle", waitingFor: "Sam to approve the release" });
    const paused = make("Tidy the docs", { lineState: "idle", progress: "Two of five pages done" });
    const failed = make("Book the hut", { lineState: "error", lineError: "the harness refused the input" });

    const list = await runCli(e, ["task", "list"]);
    expect(list.stderr).toBe("");
    const row = (id: string) => list.stdout.split("\n").find((l) => l.startsWith(id)) as string;
    expect(row(running)).toContain(`${running}  running  Fix the login`);
    expect(list.stdout).toContain("    progress: Reproduced it on Safari 18");
    expect(row(queued)).toContain(`${queued}  queued  Compare routes`);
    expect(row(waiting)).toContain(`${waiting}  waiting (Sam to approve the release)  Ship 0.6`);
    expect(row(paused)).toContain(`${paused}  paused  Tidy the docs`);
    expect(list.stdout).toContain("    progress: Two of five pages done");
    expect(row(failed)).toContain(`${failed}  error  Book the hut`);
    expect(list.stdout).toContain("    error: the harness refused the input");

    // --json keeps the task as stored: status as before, with the line's state, wait and progress.
    const json = JSON.parse((await runCli(e, ["task", "list", "--json"])).stdout) as Record<string, unknown>[];
    expect(json.find((t) => t.id === running)).toMatchObject({
      status: "in_progress",
      lineState: "running",
      waitingFor: null,
      progress: "Reproduced it on Safari 18",
    });
    expect(json.find((t) => t.id === waiting)).toMatchObject({
      lineState: "idle",
      waitingFor: "Sam to approve the release",
    });

    const me = await runCli(e, ["whoami"]);
    expect(me.stdout).toContain(
      `  ${running}  running  Fix the login  (for ${chat})\n      progress: Reproduced it on Safari 18`,
    );
    expect(me.stdout).toContain(`  ${waiting}  waiting (Sam to approve the release)  Ship 0.6`);
    expect(me.stdout).toContain(
      `  ${failed}  error  Book the hut  (for ${chat})\n      error: the harness refused the input`,
    );
    const meJson = JSON.parse((await runCli(e, ["whoami", "--json"])).stdout) as { doing: Record<string, unknown>[] };
    expect(meJson.doing.find((t) => t.id === paused)).toMatchObject({
      line: "idle",
      progress: "Two of five pages done",
    });
  });
});
