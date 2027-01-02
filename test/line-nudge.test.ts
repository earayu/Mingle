import { join } from "node:path";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  LINE_EMPTY_NUDGES,
  LINE_FULL_ROLLOVERS,
  LINE_WORK_NUDGES,
  Lines,
  lineContract,
  lineNudge,
  substantive,
} from "../src/core/lines.ts";
import { renderManual } from "../src/core/manual.ts";
import type { Harness, HarnessEvents, OpenOptions } from "../src/harness/harness.ts";
import { messageIds, type Rig, rig, runCli, until } from "./helpers.ts";

/**
 * A line that says "On it" and ends its turn is told to carry on; one that asked someone says what
 * it waits for; one that stops short anyway rests as paused, and the owner can continue it
 * (docs/spec.md 4.13 "等回复与已暂停", MING-302).
 */

let current: Rig | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const env = (t: ScriptedTurn) => t.options.env as Record<string, string>;
const isLine = (t: ScriptedTurn) => /[\\/]lines[\\/]/.test(String(t.options.cwd));
const fromOf = (input: string) => input.match(/\[task=t\w+ from=(m\w+)/)?.[1] as string;
const taskOf = (input: string) => input.match(/\[task=(t\w+)/)?.[1] as string;
const NUDGE = "[mingle] Your turn ended";
/** A command the line runs as a tool call, as a real harness reports it: the turn is not empty. */
const sh = (t: ScriptedTurn, args: string[], stdin?: string) =>
  t.tool("Bash", `"$MINGLE_CLI" ${args.join(" ")}`, () => runCli(env(t), args, stdin));

/**
 * A line driven by hand: a harness whose turns start when input is delivered and end when the test
 * says so, with a context that can be made full, background work and sessions that fail to open.
 */
async function fake(options: { stallMs?: number } = {}) {
  current = await rig(async () => {});
  const { channel, mingle, agentId } = current;
  channel.receive({ text: "@Alex hi" });
  await until(() => mingle.store.agentChats(agentId).length > 0);
  const chat = mingle.store.agentChats(agentId)[0];
  const from = mingle.store.chatMessages(chat?.id as string, 1)[0]?.id as string;
  let events: HarnessEvents | undefined;
  let aborts = 0;
  const state = {
    mingle,
    inputs: [] as string[],
    opens: [] as { resume: string | null | undefined }[],
    notes: [] as string[],
    settled: [] as string[],
    failures: [] as string[],
    full: false,
    background: 0,
    events: () => events as HarnessEvents,
    aborted: () => aborts,
    task: () =>
      mingle.store.createLineTask({
        agentId,
        title: "Job",
        fromMessage: from,
        fromChat: chat?.id as string,
        brief: "go",
      }),
    lines: undefined as unknown as Lines,
  };
  let n = 0;
  const harness = {
    open: async (o: OpenOptions, e: HarnessEvents) => {
      state.opens.push({ resume: o.resume });
      const failure = state.failures.shift();
      if (failure) throw new Error(failure);
      events = e;
      const id = `s${++n}`;
      return {
        id,
        resumed: Boolean(o.resume),
        deliver: async (input: string) => {
          state.inputs.push(input);
          e.onTurnStarted();
          return { outcome: "prompted" as const };
        },
        contextTokens: () => (state.full ? 999 : 10),
        contextWindow: () => 1000,
        background: () => state.background,
        abort: async () => {
          aborts++;
          return true;
        },
        dispose: async () => {},
      };
    },
  } as unknown as Harness;
  state.lines = new Lines({
    store: mingle.store,
    harness,
    dir: () => join(current?.home as string, "lines-fake"),
    manual: () => "",
    env: () => ({}),
    agentEnv: () => undefined,
    note: (_id, body) => state.notes.push(body),
    unanswered: () => [],
    paused: () => false,
    onSettled: (_id, outcome) => state.settled.push(outcome),
    settleMs: 50,
    retryMs: 0,
    ...(options.stallMs !== undefined ? { stallMs: options.stallMs } : {}),
  });
  return state;
}

/** The main session hands "Build the CRM" to a line and acknowledges it. */
async function handOff(t: ScriptedTurn): Promise<void> {
  for (const id of messageIds(t.input)) {
    await runCli(env(t), ["task", "run", "Build the CRM", "--from", id], "Create the CRM base, then report.");
    await runCli(env(t), ["message", "reply", id], "On it.");
  }
}

describe("a line that stops short", () => {
  it("is told to carry on when it says it is on it and ends its turn, and finishes", async () => {
    const line: string[] = [];
    let task = "";
    current = await rig(async (t) => {
      if (!isLine(t)) return handOff(t);
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        // What the main session does, wrongly done here: say it is on it, and end the turn.
        await sh(t, ["message", "reply", fromOf(t.input)], "Got it, creating the CRM base now.");
        return;
      }
      if (t.input.includes(NUDGE)) {
        await sh(t, ["message", "reply", fromOf(line[0] as string)], "The CRM base is ready.");
        await sh(t, ["task", "done", task], "Created the CRM base.");
      }
    });
    const { channel, mingle, agentId } = current;
    channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && mingle.store.task(agentId, task)?.status === "done");
    expect(line).toHaveLength(2);
    expect(line[1]).toContain(`task ${task} is still in progress`);
    expect(line[1]).toContain('task wait "<who you wait for, and for what>"');
    // Self-contained: where to speak and how to finish, even with the guide compacted away.
    expect(line[1]).toContain(`"$MINGLE_CLI" message reply ${fromOf(line[0] as string)}`);
    expect(line[1]).toContain(`"$MINGLE_CLI" task done ${task}`);
    expect(line[1]).toContain("not seen in any chat");
    expect(channel.sent.map((m) => m.text)).toContain("The CRM base is ready.");
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // Done, not nudged again.
    await new Promise((r) => setTimeout(r, 100));
    expect(line).toHaveLength(2);
  });

  it("rests as paused, not waiting for a reply, when it stops short again; the owner continues it", async () => {
    const line: string[] = [];
    let task = "";
    let mainEnv: Record<string, string> = {};
    current = await rig(async (t) => {
      if (!isLine(t)) {
        mainEnv = env(t);
        return handOff(t);
      }
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        await sh(t, ["message", "reply", fromOf(t.input)], "Got it, creating the CRM base now.");
        return;
      }
      // Told to carry on, it only talks and ends its turn again.
      t.say("I'll get to it.");
    });
    const { channel, mingle, agentId, admin } = current;
    const told: string[] = [];
    const addNote = mingle.store.addOwnerNote.bind(mingle.store);
    mingle.store.addOwnerNote = (id, body) => {
      told.push(body);
      addNote(id, body);
    };
    const asked = channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && line.length === 2);
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // No card to say it stopped: the chat is told, on the message the work is for, and so is the agent.
    const notice = await until(() => channel.sent.find((m) => m.text.includes("stopped before it was finished")));
    expect(notice.text).toContain('"Build the CRM"');
    expect(notice.replyTo).toBe(asked.platformId);
    expect(told.some((b) => b.includes(`task ${task}`) && b.includes("rests as paused"))).toBe(true);
    // One nudge for a turn that did nothing: no loop.
    await new Promise((r) => setTimeout(r, 150));
    expect(line).toHaveLength(2);
    expect(mingle.store.taskById(task)).toMatchObject({ status: "in_progress", waitingFor: null });

    const path = `/v1/admin/agents/${agentId}/tasks/${task}`;
    expect((await admin("GET", path)).json).toMatchObject({ line: "paused", waitingFor: null });
    const work = (await admin("GET", `/v1/admin/agents/${agentId}/work`)).json as {
      tasks: { id: string; line: string }[];
    };
    expect(work.tasks.find((x) => x.id === task)?.line).toBe("paused");
    // The agent sees it the same way.
    expect((await runCli(mainEnv, ["task", "show", task])).stdout).toContain(`mingle task continue ${task}`);

    // "Continue" wakes it where it stopped.
    expect((await admin("POST", `${path}/continue`)).status).toBe(200);
    await until(() => line.length === 3);
    expect(line[2]).toContain("asked you from the console to continue");
    expect(line[2]).toContain(`"$MINGLE_CLI" task done ${task}`);
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    // Stopping short again right after: no second notice.
    await new Promise((r) => setTimeout(r, 100));
    expect(channel.sent.filter((m) => m.text.includes("stopped before it was finished"))).toHaveLength(1);
    // The agent can do the same from its session.
    const before = line.length;
    const continued = await runCli(mainEnv, ["task", "continue", task]);
    expect(continued.stderr).toBe("");
    await until(() => line.length > before);

    // Finished work has nothing to continue.
    await until(() => mingle.store.taskById(task)?.lineState === "idle");
    mingle.store.setTaskStatus(agentId, task, "done");
    expect((await admin("POST", `${path}/continue`)).json).toMatchObject({ error: "task_not_paused" });
  });

  it("is not nudged after task wait, shows what it waits for, and forgets it once answered", async () => {
    const line: string[] = [];
    let task = "";
    let mainEnv: Record<string, string> = {};
    let asked = "";
    current = await rig(async (t) => {
      if (!isLine(t)) {
        mainEnv = env(t);
        return handOff(t);
      }
      line.push(t.input);
      if (t.input.includes("[task=")) {
        task = taskOf(t.input);
        await sh(t, ["message", "send"], "Sam, please approve the 43 app permissions and tell me when done.");
        await sh(t, ["task", "wait", "Sam to approve the 43 app permissions"]);
        return;
      }
      if (t.input.includes("done")) {
        asked = String(mingle.store.taskById(task)?.waitingFor);
        await sh(t, ["task", "done", task], "Permissions approved; CRM created.");
      }
    });
    const { channel, mingle, agentId, admin } = current;
    channel.receive({ text: "@Alex build the CRM" });
    await until(() => task && mingle.store.taskById(task)?.lineState === "idle");
    await new Promise((r) => setTimeout(r, 150));
    expect(line).toHaveLength(1);
    expect(mingle.store.taskById(task)?.waitingFor).toBe("Sam to approve the 43 app permissions");
    expect((await admin("GET", `/v1/admin/agents/${agentId}/tasks/${task}`)).json).toMatchObject({
      line: "waiting",
      waitingFor: "Sam to approve the 43 app permissions",
    });
    expect((await runCli(mainEnv, ["task", "show", task])).stdout).toContain(
      "waiting for: Sam to approve the 43 app permissions",
    );
    expect((await runCli(mainEnv, ["whoami"])).stdout).toContain("waiting (Sam to approve the 43 app permissions)");
    // Only a line waits like this.
    const refused = await runCli(mainEnv, ["task", "wait", "something"]);
    expect(refused.stderr).toContain("line_only");

    // The answer wakes it: what it waited for is cleared as it starts.
    const question = channel.sent.find((m) => m.text?.startsWith("Sam, please approve"));
    channel.receive({ text: "done", replyTo: question?.platformId as string });
    await until(() => mingle.store.taskById(task)?.status === "done");
    expect(asked).toBe("null");
    expect(mingle.store.taskById(task)?.waitingFor).toBeNull();
  });

  it("keeps a line that works in stages going, and pauses one that only talks", async () => {
    const f = await fake();
    const { lines, inputs, mingle } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    // Five stages of real work, each ending the turn with the task open: never paused.
    for (let stage = 1; stage <= 5; stage++) {
      f.events().onAction?.("Bash", JSON.stringify({ command: `lark table create stage-${stage}` }));
      f.events().onTurnEnded({ kind: "completed" });
      await until(() => inputs.length === stage + 1);
      expect(inputs[stage]).toContain(NUDGE);
    }
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    // A turn that only talks (a mingle command, no work) is told once more; the next one rests.
    f.events().onAction?.("Bash", '"$MINGLE_CLI" message send');
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => inputs.length === 7);
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(7);
    expect(LINE_EMPTY_NUDGES).toBe(1);

    // A follow-up gives it nudges again; a failed turn or an empty one is never nudged.
    lines.wake(task.id, "any news?");
    await until(() => inputs.length === 8);
    f.events().onTurnEnded({ kind: "completed", empty: true });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(8);
    await lines.close();
  });

  it("keeps a line going that ends a turn after every small step, well past twenty", async () => {
    const f = await fake();
    const { lines, inputs, mingle } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    for (let i = 1; i <= 40; i++) {
      // A table at a time, reported in the same command.
      f.events().onAction?.(
        "Bash",
        JSON.stringify({ command: `python3 table${i}.py && "$MINGLE_CLI" task status "table ${i} done"` }),
      );
      f.events().onTurnEnded({ kind: "completed" });
      await until(() => inputs.length === i + 1);
    }
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    expect(inputs.at(-1)).toContain(`task done ${task.id}`);
    // A turn that only talks is told once more, then the line rests.
    f.events().onAction?.("Bash", JSON.stringify({ command: '"$MINGLE_CLI" task status "still on it"' }));
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => inputs.length === 42);
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(42);
    await lines.close();
  });

  it("stops nudging a line that works without end at the safety bound", async () => {
    const f = await fake();
    const { lines, inputs, mingle } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    for (let i = 1; i <= LINE_WORK_NUDGES; i++) {
      f.events().onAction?.("Write", JSON.stringify({ file_path: `f${i}.ts` }));
      f.events().onTurnEnded({ kind: "completed" });
      await until(() => inputs.length === i + 1);
    }
    f.events().onAction?.("Write", JSON.stringify({ file_path: "last.ts" }));
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(LINE_WORK_NUDGES + 1);
    await lines.close();
  });

  it("carries a full session's open work on in a fresh one, a bounded number of times", async () => {
    const f = await fake();
    const { lines, inputs, opens, mingle } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    // The context fills up while the task is open and nothing else waits: a fresh session, from the brief.
    for (let i = 1; i <= LINE_FULL_ROLLOVERS; i++) {
      f.full = true;
      f.events().onAction?.("Bash", JSON.stringify({ command: "pnpm test" }));
      f.events().onTurnEnded({ kind: "completed" });
      await until(() => inputs.length === i + 1);
      f.full = false;
      expect(opens.at(-1)).toMatchObject({ resume: null });
      expect(inputs[i]).toContain("[task=");
      expect(inputs[i]).toContain("ran out of context");
      expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    }
    // Full again: no loop, it rests.
    f.full = true;
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");
    expect(inputs).toHaveLength(LINE_FULL_ROLLOVERS + 1);

    // A turn too large for the context goes on in a fresh session too, instead of an error.
    f.full = false;
    lines.wake(task.id, "go on");
    await until(() => inputs.length === LINE_FULL_ROLLOVERS + 2);
    f.events().onTurnEnded({ kind: "failed", failure: "input_too_large" });
    await until(() => inputs.length === LINE_FULL_ROLLOVERS + 3);
    expect(inputs.at(-1)).toContain("ran out of context (input too large)");
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    await lines.close();
  });

  it("takes a message steered into a full session's last turn along to the fresh one", async () => {
    const f = await fake();
    const { lines, inputs, opens, mingle } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    const follow = mingle.store.insertInbound({
      chatId: task.fromChat as string,
      platformId: "p-late",
      senderId: "u1",
      senderName: "Alice",
      body: "also add a Notes column",
      attachments: [],
      replyTo: task.fromMessage as string,
      triggers: true,
      createdAt: Date.now(),
    });
    mingle.store.moveInbound([follow?.id as string], "deliver");
    lines.wake(task.id, "also add a Notes column", follow?.id as string);
    await until(() => inputs.length === 2);
    // The turn ends full before it answered: the fresh session gets the message, not just the brief.
    f.full = true;
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => inputs.length === 3);
    expect(opens.at(-1)).toMatchObject({ resume: null });
    expect(inputs[2]).toContain("also add a Notes column");
    expect(inputs[2]).not.toContain("ran out of context");
    await lines.close();
  });

  it("tries a session that timed out opening once more, and reports one that fails again", async () => {
    const f = await fake();
    const { lines, inputs, opens, notes, mingle } = f;
    const task = f.task();
    f.failures.push("ACP request session/new timed out after 30000ms");
    lines.start(task);
    await until(() => inputs.length === 1);
    expect(opens).toHaveLength(2);
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    expect(notes).toHaveLength(0);
    f.events().onAction?.("Bash", '"$MINGLE_CLI" task done');
    mingle.store.setTaskStatus(task.agentId, task.id, "done");
    f.events().onTurnEnded({ kind: "completed" });
    await until(() => mingle.store.taskById(task.id)?.lineState === "idle");

    // Twice in a row: an error, and the main session hears of it.
    const second = f.task();
    f.failures.push("write EPIPE", "write EPIPE");
    lines.start(second);
    await until(() => mingle.store.taskById(second.id)?.lineState === "error");
    expect(mingle.store.taskById(second.id)?.lineError).toBe("write EPIPE");
    expect(notes.at(-1)).toContain(`task ${second.id}`);
    // Not transient: no second try.
    const third = f.task();
    const before = opens.length;
    f.failures.push("unknown model");
    lines.start(third);
    await until(() => mingle.store.taskById(third.id)?.lineState === "error");
    expect(opens.length - before).toBe(1);
    await lines.close();
  });

  it("stops a turn that reports nothing for too long and tells the main session", async () => {
    const f = await fake({ stallMs: 120 });
    const { lines, inputs, notes, mingle, aborted } = f;
    const task = f.task();
    lines.start(task);
    await until(() => inputs.length === 1);
    // Activity keeps it alive.
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 60));
      f.events().onActivity?.("thinking");
    }
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    // Background work is not being stuck.
    f.background = 1;
    await new Promise((r) => setTimeout(r, 300));
    expect(mingle.store.taskById(task.id)?.lineState).toBe("running");
    f.background = 0;
    await until(() => mingle.store.taskById(task.id)?.lineState === "error");
    expect(mingle.store.taskById(task.id)?.lineError).toContain("no progress");
    expect(aborted()).toBe(1);
    expect(notes.at(-1)).toContain(`task ${task.id}`);
    expect(f.settled).toContain("failed");
    await lines.close();
  });

  it("tells real work from talk", () => {
    expect(substantive(JSON.stringify({ command: "pnpm test" }))).toBe(true);
    expect(substantive(JSON.stringify({ file_path: "a.ts" }))).toBe(true);
    expect(substantive(undefined)).toBe(true);
    expect(substantive('"$MINGLE_CLI" message send')).toBe(false);
    expect(substantive('"$MINGLE_CLI" task status "half way"')).toBe(false);
    expect(substantive("/opt/mingle/cli.js whoami", "/opt/mingle/cli.js")).toBe(false);
    expect(substantive('"$MINGLE_CLI" task done t1')).toBe(true);
  });

  it("counts a command that works and reports in one go as work, and a message body never as a command", () => {
    const cmd = (command: string) => JSON.stringify({ command });
    expect(substantive(cmd('python3 work.py && "$MINGLE_CLI" task status "tables built"'))).toBe(true);
    expect(substantive(cmd('"$MINGLE_CLI" task status "start"; node build.mjs'))).toBe(true);
    expect(substantive(cmd('node a.mjs || "$MINGLE_CLI" message send --to c1'))).toBe(true);
    expect(substantive(cmd('"$MINGLE_CLI" whoami\nls -la'))).toBe(true);
    // Only talk, with the scene set or separators inside quotes and heredocs.
    expect(substantive(cmd('cd /w && "$MINGLE_CLI" task status "step 1; step 2 && more"'))).toBe(false);
    expect(substantive(cmd('export A=1; "$MINGLE_CLI" task status "x" && "$MINGLE_CLI" whoami'))).toBe(false);
    expect(
      substantive(cmd(`"$MINGLE_CLI" message reply m1 <<'MSG'\nDone; tables are built\nrm -rf nothing here\nMSG`)),
    ).toBe(false);
    expect(substantive(cmd('"$MINGLE_CLI" task status "a" && "$MINGLE_CLI" task done t1'))).toBe(true);
    // Another tool that mentions the CLI (a file written with it in) did work.
    expect(substantive(JSON.stringify({ file_path: "run.sh", content: '"$MINGLE_CLI" whoami' }))).toBe(true);
  });

  it("gives every line input that restarts work the same few lines it must not lose", () => {
    const text = lineNudge({ id: "t1", fromMessage: null, fromChat: "c1", threadChat: "c9" });
    expect(text).toContain('"$MINGLE_CLI" message send --to c9');
    expect(text).toContain('"$MINGLE_CLI" task done t1');
    expect(text).toContain("task wait");
    expect(lineContract({ id: "t2", fromMessage: "m5", fromChat: "c1", threadChat: null })).toContain(
      '"$MINGLE_CLI" message reply m5',
    );
  });

  it("tells a line to keep working until done, and to say what it waits for before it stops", () => {
    const guide = renderManual("Alex", "", "darwin", [], { taskId: "t9", title: "Build the CRM", home: "/h" });
    expect(guide).toContain("Keep working until the task is done.");
    expect(guide).toContain('task wait "<who you wait for, and for what>"');
  });
});
