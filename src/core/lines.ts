import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Harness, HarnessSession, TurnEnd } from "../harness/harness.ts";
import type { Agent, Store, Task } from "../store/store.ts";
import { actionDetail, fullReason } from "./cold.ts";
import { type ToolSubject, toolSubject } from "./live.ts";

/**
 * Several things at once (docs/spec.md 4.13). An agent's main session talks with people; work that
 * takes a while goes to a line: a session of the agent's own for that one task, beside the main
 * one. A line is the same agent, so it answers in the chat as the agent, about its task only.
 *
 * Sessions open for a turn and close when it ends: an idle line costs nothing, and the next
 * follow-up resumes the same conversation, or starts a new one with the brief when it cannot.
 */

/**
 * Lines of one agent working at the same time unless the owner (or the agent) set another number;
 * more wait their turn. A busy assistant runs a dozen or two long jobs at once.
 */
export const MAX_LINES = 32;
/** The range `max_lines` may be set to. */
export const MAX_LINES_RANGE = { min: 1, max: 128 } as const;

export interface LineDeps {
  readonly store: Store;
  readonly harness: Harness;
  /** Where the line works: its own directory, outside the agent's home. */
  readonly dir: (agent: Agent, task: Task) => string;
  /** The guide the line's session opens with. */
  readonly manual: (agent: Agent, task: Task) => string;
  /** Mingle's variables for this line: its own token, scoped to the task. */
  readonly env: (agent: Agent, task: Task) => Record<string, string>;
  /** Global defaults passed below agent variables (e.g. network proxy). */
  readonly baseEnv?: () => Readonly<Record<string, string>>;
  /** The variables the owner set for the agent. */
  readonly agentEnv: (agentId: string) => Promise<Record<string, string>> | undefined;
  /** Told with the agent's next input: no turn of its own (like the owner's notes). */
  readonly note: (agentId: string, body: string) => void;
  /**
   * Follow-ups handed to the line and not answered yet. Kept in the store, so what was handed over
   * before a restart (or while the line waited for a free slot) still reaches it.
   */
  readonly unanswered: (task: Task) => { id: string; input: string }[];
  /**
   * The message the work is for, with what was said before it in that chat: the brief is written by
   * the main session, and the line should not have to go and find the conversation it came from.
   */
  readonly source?: (task: Task) => string;
  /**
   * The latest of what was said in the line's thread, for a line whose conversation could not be
   * resumed: the thread is the work's record, beyond the brief and the last summary.
   */
  readonly thread?: (task: Task) => string;
  readonly paused: (agentId: string) => boolean;
  /**
   * A step the line finished (a tool call), already in one line and with secrets taken out: kept
   * with the task for the console (docs/spec.md 4.13 "任务详情"). Default: the store.
   */
  readonly onAction?: (taskId: string, action: { at: number; tool: string; detail: string }) => void;
  /**
   * Progress inside a line's turn, for live replies opened for its work: a tool call's name and what
   * it works on, with the line's secrets already taken out.
   */
  readonly onActivity?: (taskId: string, kind: "thinking" | "tool", detail?: string, subject?: ToolSubject) => void;
  /** A tool call got its input late (`input`) or finished (`end`), for live replies. */
  readonly onStep?: (taskId: string, phase: "input" | "end", tool: string, subject?: ToolSubject) => void;
  /** A line finished, failed, or was stopped: settle any live replies still open for it. */
  readonly onSettled?: (taskId: string, outcome: "unanswered" | "failed" | "stopped") => void;
  readonly log?: (line: string) => void;
  /**
   * How long a line whose background work ended waits for the turn the harness begins on its own
   * before it closes the session. Default `SETTLE_MS`.
   */
  readonly settleMs?: number;
  /** How long before a session that would not open is tried once more. Default `OPEN_RETRY_MS`. */
  readonly retryMs?: number;
  /** How long a turn may report nothing before it counts as stuck. Default `LINE_STALL_MS`. */
  readonly stallMs?: number;
}

/**
 * A turn ended while commands the line started in the background still run (Claude Code refuses a
 * long foreground `sleep` and the model backgrounds it): the session stays open, or closing it would
 * kill them and the line would never answer. When they end, the harness begins a turn of its own;
 * if none begins within this long, the line closes as after any turn.
 */
export const SETTLE_MS = 15_000;

/**
 * A line that ends its turn with its task still open, without `task done` or `task wait`, is told to
 * carry on (docs/spec.md 4.13 "等回复与已暂停"). Models used to the main session's "say On it, then end
 * your turn" do that here too, and nothing would wake the line again; others end a turn after every
 * stage of a long job. How often depends on what the turn did:
 *
 * - A turn that did no real work (no tool call, or only `mingle` commands that talk or look) is told
 *   once (`LINE_EMPTY_NUDGES`); if the turn after that does no work either, the line rests as paused,
 *   so it does not spend its owner's quota in a loop. The console offers to continue it.
 * - A turn that did real work resets that count and is told to carry on again, up to
 *   `LINE_WORK_NUDGES` times per input it was handed: a bound for a line that runs away, wide enough
 *   for a model that ends a turn after every small step of a long job (a table at a time). A line
 *   that stops working is caught by the empty-turn count and `LINE_STALL_MS` long before it.
 */
export const LINE_EMPTY_NUDGES = 1;
export const LINE_WORK_NUDGES = 120;

/**
 * How many times one input's work moves to a fresh session when the line's context is full and its
 * task is still open (docs/spec.md 4.13). More, and it rests: a job that fills a session from its
 * brief alone would loop.
 */
export const LINE_FULL_ROLLOVERS = 2;

/** Wait before a session that would not open (a transient timeout or broken pipe) is tried again. */
export const OPEN_RETRY_MS = 2000;

/**
 * A turn under way that reports nothing (no thinking, no tool call, no compaction) for this long,
 * with no background work, is stuck: the line stops with an error and the main session hears of it.
 */
export const LINE_STALL_MS = 25 * 60_000;

/** Errors from opening a session that are worth one more try: a timeout, or a channel that broke. */
const TRANSIENT = /timed?[ -]?out|ETIMEDOUT|ECONNRESET|EPIPE|ECONNREFUSED|socket hang up|closed unexpectedly/i;

/** Whether an error opening a session is transient. */
export function transient(message: string): boolean {
  return TRANSIENT.test(message);
}

/** Shell words that only set the scene for the command after them: they move no work of their own. */
const SCENE = /^(?:cd|pushd|popd|export|set|unset|source|\.|true|:)(?:\s|$)|^[A-Za-z_][A-Za-z0-9_]*=\S*$/;

/** The command a shell tool ran, out of its input as the harness reported it (JSON, or the command). */
function commandOf(input: string): string | undefined {
  const text = input.trim();
  if (!text.startsWith("{")) return text;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    for (const key of ["command", "cmd", "script"]) {
      const value = parsed[key];
      if (typeof value === "string") return value;
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value.join(" ");
    }
    // Another tool (a file written, a search, an MCP call): it worked on something of its own.
    return undefined;
  } catch {
    return text;
  }
}

/**
 * A shell command cut into what runs one after another (`&&`, `||`, `;`, `&`, a new line), quotes and
 * heredoc bodies left whole: a message body is never taken for a command.
 */
export function shellSteps(command: string): string[] {
  const text = command.replace(
    /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
    (_m, _q, _tag, rest: string) => `<<BODY${rest}`,
  );
  const steps: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote) {
      current += c;
      if (c === "\\" && quote === '"' && i + 1 < text.length) current += text[++i];
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      current += c;
      continue;
    }
    if (c === "\\" && i + 1 < text.length) {
      current += c + text[++i];
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      steps.push(current);
      current = "";
      i++;
      continue;
    }
    // A lone `&` (not `>&`, `&>`): what runs after it is a step of its own too.
    if (c === ";" || c === "\n" || (c === "&" && text[i - 1] !== ">" && text[i + 1] !== ">")) {
      steps.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  steps.push(current);
  return steps.map((step) => step.trim()).filter(Boolean);
}

/**
 * Whether a finished tool call moved the work: any tool but a shell command, and any shell command
 * with at least one step that is not a `mingle` command that only talks or looks (`message send`,
 * `task status`, `whoami`…). `python3 work.py && "$MINGLE_CLI" task status "…"` did work; `task done`
 * and `task wait` settle the turn on their own.
 */
export function substantive(input: string | undefined, cliPath?: string): boolean {
  if (!input) return true;
  const isMingle = (step: string) =>
    step.includes("MINGLE_CLI") || (cliPath !== undefined && cliPath.length >= 6 && step.includes(cliPath));
  if (!isMingle(input)) return true;
  const command = commandOf(input);
  if (command === undefined) return true;
  return shellSteps(command).some((step) => {
    if (isMingle(step)) return /\btask\s+(done|wait)\b/.test(step);
    return !SCENE.test(step);
  });
}

/**
 * The few lines a line must never lose (docs/spec.md 4.13): where what it says goes, how it finishes,
 * and how it waits. Self-contained, with the task's own message and chat, because a session with no
 * appended system prompt had its guide only in its first input, which a compacted or long-resumed
 * context may no longer hold.
 */
export function lineContract(task: Pick<Task, "id" | "fromMessage" | "fromChat" | "threadChat">): string {
  const chat = task.threadChat ?? task.fromChat;
  const say = task.fromMessage
    ? `"$MINGLE_CLI" message reply ${task.fromMessage}`
    : `"$MINGLE_CLI" message send --to ${chat ?? "<chat>"}`;
  return [
    `- Text you write here is not seen in any chat. To give the person the result or ask them something, run ${say} with the message on standard input.`,
    `- When the whole task is done, run "$MINGLE_CLI" task done ${task.id} with a summary on standard input.`,
    `- If you asked someone and cannot go on without their answer, run "$MINGLE_CLI" task wait "<who you wait for, and for what>", then end your turn.`,
  ].join("\n");
}

/** What a line's session is reminded of after its context was compacted, or when it is resumed. */
export function lineReminder(task: Pick<Task, "id" | "fromMessage" | "fromChat" | "threadChat">): string {
  return `[mingle] You work on task ${task.id} in the background. Remember:\n${lineContract(task)}`;
}

/** What a line that moved to a fresh session because the old one was full is told. */
function rolloverNote(task: Task, why: string): string {
  return `[mingle] Your previous session on task ${task.id} ran out of context (${why}) and was closed; this is a fresh one. Check what is already done (your working directory, the thread above, your last progress) and carry on from there.\n${lineContract(task)}`;
}

/** What a line that stopped short is told (docs/spec.md 4.13). */
export function lineNudge(task: Pick<Task, "id" | "fromMessage" | "fromChat" | "threadChat">): string {
  return `[mingle] Your turn ended, but task ${task.id} is still in progress and you did not run "task done" or "task wait". Saying "On it" and ending your turn stops this session: nobody wakes you again. Carry on with the work now.\n${lineContract(task)}`;
}

interface Line {
  readonly taskId: string;
  readonly agentId: string;
  /** Inputs waiting for the line's next turn. */
  pending: string[];
  /**
   * Messages steered into the turn under way. One that lands as the turn ends can be taken and
   * never acted on; if it is still unanswered when the turn ends, it goes in again as the next.
   */
  steered: Map<string, string>;
  /** Messages already in `pending`, so a recovered follow-up is not handed over twice. */
  pendingIds: Set<string>;
  /**
   * Not run since Mingle (re)started or the agent came back: its next turn picks up the follow-ups
   * the store says are still unanswered, which the memory of the previous run took with it.
   */
  recovering: boolean;
  session?: HarnessSession | undefined;
  /** A turn is under way, or its session is opening. */
  active: boolean;
  /** Bumped whenever the line is let go, so a late event of an old session changes nothing. */
  generation: number;
  /** A turn of its session is under way, prompted or begun by the harness itself. */
  turning: boolean;
  /** What the turn under way is doing right now, for the console; unset between turns. */
  live?: LiveStep | undefined;
  /** Checks on background work after a turn ended with some still running. */
  watch?: ReturnType<typeof setInterval> | undefined;
  /** Its harness reported a failed compaction, or a turn too large for the context: why. */
  noRoom?: string | undefined;
  /**
   * Why its session is too full to go on (docs/spec.md 4.1, earayu/Mingle#222): the next run opens
   * a fresh one that starts from the brief, instead of resuming a context with no room left.
   */
  full?: string | undefined;
  /** Told to carry on after turns with no real work, since the last such turn with work (`LINE_EMPTY_NUDGES`). */
  emptyNudges: number;
  /** Told to carry on since the last input it was handed (`LINE_WORK_NUDGES`). */
  nudges: number;
  /** Moved to a fresh session because the old one was full, since the last input (`LINE_FULL_ROLLOVERS`). */
  rollovers: number;
  /** The turn under way, or the one that just ended, did real work (`substantive`). */
  acted: boolean;
  /** When the turn under way last reported anything. */
  lastProgressAt: number;
  /** Checks that the turn under way is not stuck (`LINE_STALL_MS`). */
  stall?: ReturnType<typeof setTimeout> | undefined;
}

/** What a line's turn is doing this moment: thinking, or running a tool (named, not yet finished). */
export interface LiveStep {
  readonly kind: "thinking" | "tool";
  readonly tool?: string;
  readonly at: number;
}

/** Values shorter than this are not taken out of a step: too likely to be ordinary words. */
const SECRET_MIN = 6;

/** Take the values of the line's variables out of what a step says (docs/spec.md 4.9: never stored). */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= SECRET_MIN) out = out.split(secret).join("••••");
  return out;
}

export class Lines {
  private readonly lines = new Map<string, Line>();
  private readonly deps: LineDeps;
  private stopping = false;

  constructor(deps: LineDeps) {
    this.deps = deps;
  }

  /** Work that was under way when Mingle stopped, or when the agent was paused, goes on. */
  restore(agentId?: string): void {
    for (const task of this.deps.store.activeLines(agentId)) {
      if (this.deps.paused(task.agentId)) continue;
      if (task.lineState === "running") {
        this.wake(
          task.id,
          `[mingle] Your work on this task was interrupted (Mingle restarted, or the owner paused and resumed you). Continue where you left off.\n${lineContract(task)}`,
        );
      } else this.schedule(task.agentId);
    }
  }

  /**
   * Whether a line may not have read this message yet: it waits for the line's next turn, or was
   * steered into the turn under way, which can take it and never act on it.
   */
  holds(messageId: string): boolean {
    for (const line of this.lines.values())
      if (line.pendingIds.has(messageId) || line.steered.has(messageId)) return true;
    return false;
  }

  /** Start a new task's line, now or once a line is free. */
  start(task: Task): void {
    this.line(task).pending.push(this.brief(task));
    this.schedule(task.agentId);
  }

  /** Hand the line something (`messageId`: the message it is): into the turn under way, or as its next. */
  wake(taskId: string, input: string, messageId?: string): void {
    const task = this.deps.store.taskById(taskId);
    if (!task || task.lineState === "ended") return;
    const line = this.line(task);
    if (line.active && line.session) {
      if (messageId) line.steered.set(messageId, input);
      // Someone answered or added something: what it waited for may be settled, and it gets nudges again.
      this.fresh(line);
      if (task.waitingFor) this.deps.store.updateLine(task.id, { waitingFor: null });
      const session = line.session;
      // Refused (the turn just ended, say): it waits for the line's next turn instead.
      const later = () => {
        if (messageId) line.steered.delete(messageId);
        if (line.session === session && line.active) {
          if (messageId) {
            if (line.pendingIds.has(messageId)) return;
            line.pendingIds.add(messageId);
          }
          line.pending.push(input);
          return;
        }
        this.wake(taskId, input, messageId);
      };
      void session.deliver(input, randomUUID()).then((r) => r.outcome === "rejected" && later(), later);
      return;
    }
    if (messageId) {
      if (line.pendingIds.has(messageId)) return;
      line.pendingIds.add(messageId);
    }
    line.pending.push(input);
    if (task.lineState !== "running") this.deps.store.updateLine(task.id, { lineState: "queued" });
    this.schedule(task.agentId);
  }

  /** The agent's limit changed: start what waits, if there is room now. */
  reschedule(agentId: string): void {
    this.schedule(agentId);
  }

  /** What the line's turn is doing this moment, while one is under way. */
  live(taskId: string): LiveStep | undefined {
    const line = this.lines.get(taskId);
    return line?.active ? line.live : undefined;
  }

  /** How many lines of this agent are working or waiting for a free line. */
  busy(agentId: string): number {
    return this.deps.store.activeLines(agentId).length;
  }

  /** The owner stopped one task: its line ends for good. */
  async end(taskId: string): Promise<void> {
    const line = this.lines.get(taskId);
    this.lines.delete(taskId);
    this.deps.store.updateLine(taskId, { lineState: "ended" });
    this.deps.onSettled?.(taskId, "stopped");
    if (line) await this.letGo(line, true);
    const task = this.deps.store.taskById(taskId);
    if (task) this.schedule(task.agentId);
  }

  /**
   * The line closed its own task, from inside its turn (someone told it to stop): it ends for good
   * once this turn is over, without cutting off the command that closed it.
   */
  release(taskId: string): void {
    this.deps.store.updateLine(taskId, { lineState: "ended" });
    const line = this.lines.get(taskId);
    if (!line) return;
    line.pending = [];
    line.pendingIds.clear();
    line.steered.clear();
    if (!line.active) {
      this.lines.delete(taskId);
      void this.letGo(line, false);
    }
  }

  /**
   * `/stop`: every line of the agent stops its turn and waits; the next message handed to it wakes
   * it. Queued ones stay queued.
   */
  async stopAll(agentId: string): Promise<boolean> {
    let stopped = false;
    for (const line of [...this.lines.values()].filter((l) => l.agentId === agentId)) {
      if (!line.active) continue;
      stopped = true;
      line.pending = [];
      line.pendingIds.clear();
      const gen = await this.letGo(line, true);
      if (line.generation === gen && this.deps.store.taskById(line.taskId)?.lineState !== "ended") {
        this.deps.store.updateLine(line.taskId, { lineState: "idle" });
      }
    }
    return stopped;
  }

  /** Paused or deleted: close the sessions, keep where each line stood for when it comes back. */
  async suspend(agentId: string): Promise<void> {
    for (const line of [...this.lines.values()].filter((l) => l.agentId === agentId)) {
      this.lines.delete(line.taskId);
      await this.letGo(line, true);
    }
  }

  async close(): Promise<void> {
    this.stopping = true;
    await Promise.all([...this.lines.values()].map((line) => this.letGo(line, false)));
    this.lines.clear();
  }

  private line(task: Task): Line {
    let line = this.lines.get(task.id);
    if (!line) {
      line = {
        taskId: task.id,
        agentId: task.agentId,
        pending: [],
        steered: new Map(),
        pendingIds: new Set(),
        recovering: true,
        active: false,
        generation: 0,
        turning: false,
        emptyNudges: 0,
        nudges: 0,
        rollovers: 0,
        acted: false,
        lastProgressAt: 0,
      };
      this.lines.set(task.id, line);
    }
    return line;
  }

  /** A new input: the line may be told to carry on, and move to a fresh session, again. */
  private fresh(line: Line): void {
    line.emptyNudges = 0;
    line.nudges = 0;
    line.rollovers = 0;
  }

  /** The brief a line starts from: the task, the message it came from, and what is asked. */
  private brief(task: Task, previous?: string, again = false): string {
    const parts = [
      `[task=${task.id} from=${task.fromMessage ?? "-"} chat=${task.fromChat ?? "-"}] ${task.title}`,
      task.brief ?? "",
      this.deps.source?.(task) ?? "",
    ];
    if (task.summary) parts.push(`What you reported last time:\n${task.summary}`);
    if (again) parts.push(this.deps.thread?.(task) ?? "");
    if (previous) parts.push(previous);
    return parts.filter(Boolean).join("\n\n");
  }

  /** Start the lines that have something to do, while there is room. */
  private schedule(agentId: string): void {
    if (this.stopping || this.deps.paused(agentId)) return;
    const working = () => [...this.lines.values()].filter((l) => l.agentId === agentId && l.active).length;
    const most = this.deps.store.agent(agentId)?.maxLines ?? MAX_LINES;
    const waiting = this.deps.store
      .activeLines(agentId)
      .map((task) => ({ task, line: this.line(task) }))
      .filter(({ line }) => !line.active);
    for (const { task, line } of waiting) {
      if (working() >= most) break;
      // Queued since a restart with nothing in hand: it starts from its brief again.
      if (!line.pending.length) line.pending.push(this.brief(task));
      void this.run(line);
    }
  }

  /** `carry`: the same input goes on in a fresh session (a full one closed), so its counts stay. */
  private async run(line: Line, carry = false): Promise<void> {
    const { store } = this.deps;
    const task = store.taskById(line.taskId);
    const agent = task && store.agent(task.agentId);
    if (!task || !agent) {
      this.lines.delete(line.taskId);
      return;
    }
    line.active = true;
    if (!carry) this.fresh(line);
    const gen = ++line.generation;
    store.updateLine(task.id, { lineState: "running", lineError: null, waitingFor: null });
    let session: HarnessSession;
    try {
      session = await this.open(line, agent, task, gen);
    } catch (error) {
      if (gen !== line.generation) return;
      const why = (error as Error).message;
      if (!transient(why) || this.stopping) return this.failed(line, task, why);
      // A timeout or a broken channel while opening: once more after a short wait, then give up.
      this.deps.log?.(`line ${task.id}: could not open a session (${why}); trying again`);
      await new Promise((r) => setTimeout(r, this.deps.retryMs ?? OPEN_RETRY_MS));
      if (gen !== line.generation || this.stopping) return;
      try {
        session = await this.open(line, agent, task, gen);
      } catch (again) {
        if (gen !== line.generation) return;
        this.failed(line, task, (again as Error).message);
        return;
      }
    }
    if (gen !== line.generation) {
      await session.dispose().catch(() => {});
      return;
    }
    line.session = session;
    if (task.sessionId !== session.id) store.updateLine(task.id, { sessionId: session.id });
    if (line.recovering) {
      line.recovering = false;
      for (const { id, input } of this.deps.unanswered(task)) {
        if (!line.pendingIds.has(id)) line.pending.push(input);
      }
    }
    // A new conversation instead of the old one: it starts from the brief, not from nothing.
    const fresh = Boolean(task.sessionId) && !session.resumed;
    const input = line.pending.join("\n\n");
    line.pending = [];
    line.pendingIds.clear();
    const text = fresh ? this.brief(task, input, true) : input;
    const result = await session.deliver(text, randomUUID()).catch((error: Error) => ({
      outcome: "rejected" as const,
      reason: error.message,
    }));
    if (result.outcome === "rejected" && gen === line.generation) {
      this.failed(line, task, result.reason ?? "the harness refused the input");
    }
  }

  private async open(line: Line, agent: Agent, task: Task, gen: number): Promise<HarnessSession> {
    const dir = this.deps.dir(agent, task);
    mkdirSync(dir, { recursive: true });
    const own = (await this.deps.agentEnv(agent.id)) ?? {};
    const base = this.deps.baseEnv?.() ?? {};
    const mine = this.deps.env(agent, task);
    const env = { ...base, ...own, ...mine };
    const options = {
      harness: agent.harness,
      model: agent.model,
      effort: agent.effort,
      cwd: dir,
      appendSystemPrompt: this.deps.manual(agent, task),
      reminder: lineReminder(task),
      env,
    };
    // The owner's variables, the proxy (it can carry a password) and the line's token; not Mingle's
    // own address or the CLI's path, which steps name all the time. Longest first, so a value that
    // contains another is taken out whole.
    const secrets = [...Object.values(base), ...Object.values(own), mine.MINGLE_TOKEN ?? ""].sort(
      (x, y) => y.length - x.length,
    );
    const subject = (input?: string) => (input ? toolSubject(input, (text) => redact(text, secrets)) : undefined);
    const progress = () => {
      line.lastProgressAt = Date.now();
    };
    const events = {
      onTurnStarted: () => {
        if (gen !== line.generation) return;
        line.turning = true;
        line.acted = false;
        progress();
        this.unwatch(line);
        this.guard(line, task);
      },
      onActivity: (kind: "thinking" | "tool", detail?: string, input?: string) => {
        if (gen !== line.generation) return;
        progress();
        line.live = { kind, ...(kind === "tool" && detail ? { tool: detail } : {}), at: Date.now() };
        this.deps.onActivity?.(task.id, kind, detail, subject(input));
      },
      onToolInput: (tool: string, input: string) => {
        if (gen !== line.generation) return;
        progress();
        this.deps.onStep?.(task.id, "input", tool, subject(input));
      },
      onAction: (tool: string, input?: string) => {
        if (gen !== line.generation) return;
        this.deps.onStep?.(task.id, "end", tool, subject(input));
        line.live = undefined;
        progress();
        if (substantive(input, mine.MINGLE_CLI)) line.acted = true;
        const action = { at: Date.now(), tool, detail: actionDetail(input, (text) => redact(text, secrets)) };
        if (this.deps.onAction) this.deps.onAction(task.id, action);
        else this.deps.store.addTaskAction(task.id, action);
      },
      onTurnEnded: (outcome: TurnEnd) => {
        if (gen !== line.generation) return;
        line.turning = false;
        line.live = undefined;
        this.unguard(line);
        if (outcome.kind === "failed" && outcome.failure === "input_too_large") {
          line.noRoom ??= `input too large${outcome.reason ? `: ${outcome.reason}` : ""}`;
        }
        // Judged while the session is still open: a rested line has no session to ask later.
        line.full ??= fullReason({
          ...(line.noRoom !== undefined ? { noRoom: line.noRoom } : {}),
          tokens: line.session?.contextTokens?.() ?? null,
          contextWindow: line.session?.contextWindow?.() ?? null,
        });
        void this.ended(line, outcome);
      },
      onCompaction: (outcome: "completed" | "aborted" | "failed", trigger?: string, reason?: string) => {
        if (gen !== line.generation) return;
        progress();
        if (outcome === "failed") {
          line.noRoom = `compaction failed${reason ? `: ${reason}` : ""}`;
          this.deps.log?.(`line ${task.id}: compaction failed (${trigger ?? "auto"}${reason ? `: ${reason}` : ""})`);
        } else if (outcome === "completed") line.noRoom = undefined;
      },
    };
    const full = line.full;
    line.full = undefined;
    line.noRoom = undefined;
    if (full && task.sessionId) {
      this.deps.log?.(`line ${task.id}: session full (${full}); starting over from the brief`);
      try {
        return await this.deps.harness.open({ ...options, resume: null }, events);
      } catch (error) {
        // Still full: the next run tries a fresh session again rather than the full one.
        line.full = full;
        throw error;
      }
    }
    try {
      return await this.deps.harness.open({ ...options, resume: task.sessionId }, events);
    } catch (error) {
      // The old conversation would not open: a new one, which starts from the brief.
      if (!task.sessionId) throw error;
      this.deps.log?.(`line ${task.id}: could not resume (${(error as Error).message}); starting over`);
      // `resumed` is false on it, so the brief goes with the input.
      return await this.deps.harness.open({ ...options, resume: null }, events);
    }
  }

  /** A turn ended: the next input goes in, or the session closes until the next follow-up. */
  private async ended(line: Line, outcome: TurnEnd): Promise<void> {
    const { store } = this.deps;
    const task = store.taskById(line.taskId);
    if (!task) return;
    // It closed its own task in this turn: nothing more to do, ever.
    if (task.lineState === "ended") {
      this.lines.delete(line.taskId);
      this.deps.onSettled?.(line.taskId, "unanswered");
      await this.letGo(line, false);
      this.schedule(line.agentId);
      return;
    }
    // What came in during the turn and is still unanswered: it may never have been seen.
    for (const [id, input] of line.steered) {
      if (store.message(id)?.state === "delivered") line.pending.push(input);
    }
    line.steered.clear();
    const open = task.status === "in_progress" && !task.waitingFor;
    // Too full to go on with work still open: a fresh session carries it on from the brief.
    const tooLarge = outcome.kind === "failed" && outcome.failure === "input_too_large";
    if (
      line.full &&
      line.session &&
      open &&
      !line.pending.length &&
      (tooLarge || (outcome.kind === "completed" && !outcome.empty)) &&
      (line.session.background?.() ?? 0) === 0
    ) {
      if (line.rollovers < LINE_FULL_ROLLOVERS) {
        line.rollovers += 1;
        this.deps.log?.(
          `line ${task.id}: session full (${line.full}) with the task open; carrying on in a fresh one (${line.rollovers})`,
        );
        line.pending.push(rolloverNote(task, line.full));
        await this.letGo(line, false);
        void this.run(line, true);
        return;
      }
      this.deps.log?.(`line ${task.id}: session full again after ${line.rollovers} fresh sessions; resting`);
      if (!tooLarge) return this.rest(line);
    }
    if (outcome.kind === "failed") {
      this.failed(line, task, outcome.reason ?? outcome.failure ?? "the turn failed");
      return;
    }
    // Too full to take the next input: a fresh session takes it, from the brief.
    if (line.pending.length && line.session && line.full) {
      await this.letGo(line, false);
      void this.run(line);
      return;
    }
    if (line.pending.length && line.session) {
      const input = line.pending.join("\n\n");
      line.pending = [];
      line.pendingIds.clear();
      this.fresh(line);
      if (task.waitingFor) store.updateLine(task.id, { waitingFor: null });
      const gen = line.generation;
      const result = await line.session.deliver(input, randomUUID()).catch((error: Error) => ({
        outcome: "rejected" as const,
        reason: error.message,
      }));
      // Refused: the line would wait for a turn that never comes. It stops with an error, which the
      // main session hears about, and the next follow-up starts it again.
      if (result.outcome === "rejected" && gen === line.generation) {
        this.failed(line, task, result.reason ?? "the harness refused the input");
      }
      return;
    }
    // Still working in the background: the harness wakes the session when that work ends.
    if (task.status === "in_progress" && (line.session?.background?.() ?? 0) > 0) {
      this.watch(line);
      return;
    }
    // Stopped short: its task is open, it did not say what it waits for, and nothing will wake it.
    if (outcome.kind === "completed" && !outcome.empty && open && line.session && !line.full && this.nudge(line)) {
      this.deps.log?.(
        `line ${task.id}: turn ended with the task open and no task wait; nudging (${line.nudges}${line.acted ? "" : ", no work"})`,
      );
      const gen = line.generation;
      const result = await line.session.deliver(lineNudge(task), randomUUID()).catch((error: Error) => ({
        outcome: "rejected" as const,
        reason: error.message,
      }));
      if (result.outcome !== "rejected" || gen !== line.generation) return;
      // Refused: no turn comes of it, so the line rests as after any turn.
      this.deps.log?.(`line ${task.id}: nudge refused (${result.reason ?? "no reason"}); resting`);
    }
    await this.rest(line);
  }

  /** Whether a line that stopped short is told to carry on (`LINE_EMPTY_NUDGES`, `LINE_WORK_NUDGES`); counts it. */
  private nudge(line: Line): boolean {
    if (line.nudges >= LINE_WORK_NUDGES) return false;
    if (line.acted) line.emptyNudges = 0;
    else if (line.emptyNudges >= LINE_EMPTY_NUDGES) return false;
    else line.emptyNudges += 1;
    line.nudges += 1;
    return true;
  }

  /**
   * While a turn is under way: one that reports nothing for the stall limit, with no background work,
   * is stuck. It is stopped with an error, which the main session hears about.
   */
  private guard(line: Line, task: Task): void {
    this.unguard(line);
    const limit = this.deps.stallMs ?? LINE_STALL_MS;
    const gen = line.generation;
    const check = (wait: number) => {
      line.stall = setTimeout(() => {
        if (gen !== line.generation || !line.turning || !line.session) return;
        const quiet = Date.now() - line.lastProgressAt;
        if (quiet < limit) return check(limit - quiet);
        // Waiting on its own background work is not being stuck.
        if ((line.session.background?.() ?? 0) > 0) return check(limit);
        const minutes = Math.round(quiet / 60_000);
        this.failed(
          line,
          task,
          `no progress for ${minutes} minute${minutes === 1 ? "" : "s"}; the turn looked stuck and was stopped`,
          true,
        );
      }, wait);
      line.stall.unref?.();
    };
    check(limit);
  }

  private unguard(line: Line): void {
    clearTimeout(line.stall);
    line.stall = undefined;
  }

  /** Nothing more to do for now: the session closes until the next follow-up. */
  private async rest(line: Line): Promise<void> {
    this.deps.onSettled?.(line.taskId, "unanswered");
    const gen = await this.letGo(line, false);
    if (line.generation === gen && this.deps.store.taskById(line.taskId)?.lineState === "running") {
      this.deps.store.updateLine(line.taskId, { lineState: "idle" });
    }
    this.schedule(line.agentId);
  }

  /**
   * Keep the session open while its background work runs. Once none runs and no turn has begun for
   * `settleMs`, rest.
   */
  private watch(line: Line): void {
    this.unwatch(line);
    const settle = this.deps.settleMs ?? SETTLE_MS;
    const every = Math.max(10, Math.min(1000, settle / 3));
    const gen = line.generation;
    let quietSince: number | undefined;
    line.watch = setInterval(() => {
      if (gen !== line.generation || line.turning || !line.session) return this.unwatch(line);
      if ((line.session.background?.() ?? 0) > 0) {
        quietSince = undefined;
        return;
      }
      quietSince ??= Date.now();
      if (Date.now() - quietSince < settle) return;
      this.unwatch(line);
      this.deps.log?.(`line ${line.taskId}: background work ended without starting a new turn; resting`);
      void this.rest(line);
    }, every);
    line.watch.unref?.();
  }

  private unwatch(line: Line): void {
    clearInterval(line.watch);
    line.watch = undefined;
  }

  private failed(line: Line, task: Task, why: string, abort = false): void {
    this.deps.log?.(`line ${task.id}: ${why}`);
    this.deps.store.updateLine(task.id, { lineState: "error", lineError: why.slice(0, 300) });
    this.deps.onSettled?.(task.id, "failed");
    this.deps.note(
      task.agentId,
      `[mingle] The work on task ${task.id} ("${task.title}") stopped with an error: ${why.slice(0, 300)}. Tell the person who asked, or start it again with task run.`,
    );
    void this.letGo(line, abort).then(() => this.schedule(task.agentId));
  }

  private async letGo(line: Line, abort: boolean): Promise<number> {
    const gen = ++line.generation;
    line.active = false;
    line.turning = false;
    line.live = undefined;
    line.steered.clear();
    this.unwatch(line);
    this.unguard(line);
    const session = line.session;
    line.session = undefined;
    if (!session) return gen;
    if (abort) await session.abort().catch(() => false);
    await session.dispose().catch(() => {});
    return gen;
  }
}
