import { afterEach, describe, expect, it } from "vitest";
import type { ChannelConnection, OutboundMessage, SendResult } from "../src/channels/channel.ts";
import { mentionsEveryone, withoutLeadingMentions } from "../src/channels/mention.ts";
import { formatMessage } from "../src/core/format.ts";
import { Outbox } from "../src/core/outbox.ts";
import { Store } from "../src/store/store.ts";
import { type Rig, rig, until } from "./helpers.ts";

/**
 * MING-310: what Mingle says about a message never lies, and what people wrote reaches the agent as
 * they wrote it.
 */
describe("group-wide mentions in text", () => {
  it("reads @所有人, @all and the like as whole words, never in code or an address", () => {
    for (const text of [
      "@所有人 周六集合",
      "请 @全体成员 注意",
      "@all standup now",
      "@everyone.",
      "hi @here",
      "@channel",
    ])
      expect(mentionsEveryone(text), text).toBe(true);
    for (const text of ["@allen are you in?", "mail me at team@all.example", "`@all`", "all hands", "@Alex"])
      expect(mentionsEveryone(text), text).toBe(false);
  });

  it("reads a command written to the agent with its name in front", () => {
    expect(withoutLeadingMentions("@Alex /stop", ["Alex"])).toBe("/stop");
    expect(withoutLeadingMentions("  @猫猫 @Alex   /stop ", ["Alex", "猫猫"])).toBe("/stop");
    expect(withoutLeadingMentions("/stop", ["Alex"])).toBe("/stop");
    // Telegram: the bot is named "@AlexBot" and people type its username in any case.
    expect(withoutLeadingMentions("@alexbot /stop", ["@AlexBot"])).toBe("/stop");
    // Someone else's name in front is not the agent's command.
    expect(withoutLeadingMentions("@Bob /stop", ["Alex"])).toBe("@Bob /stop");
    expect(withoutLeadingMentions("@Alexander /stop", ["Alex"])).toBe("@Alexander /stop");
  });
});

describe("the owner's @所有人 in a group", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  const setup = async () => {
    current = await rig(async () => {}, { owner: "u1" });
    return current;
  };

  it("wakes the agent like an @-mention", async () => {
    const { channel, turns } = await setup();
    channel.receive({ text: "@所有人 周六早上八点集合", addressedToBot: false, mentioned: false });
    await until(() => turns.length >= 1);
    expect(turns[0]?.input).toContain("@所有人 周六早上八点集合");
  });

  it("wakes it when the chat app reports the mention without writing it out", async () => {
    const { channel, turns } = await setup();
    channel.receive({ text: "周会改到三点", addressedToBot: false, mentioned: false, mentionAll: true });
    await until(() => turns.length >= 1);
  });

  it("stays background from anyone else, so a big group's notices wake nobody", async () => {
    const { mingle, channel, agentId, turns } = await setup();
    const other = { id: "u2", name: "Li Si", isBot: false };
    channel.receive({ text: "@all 今晚八点系统维护", sender: other, addressedToBot: false, mentioned: false });
    channel.receive({ text: "请查收", sender: other, addressedToBot: false, mentioned: false, mentionAll: true });
    const group = await until(() => mingle.store.agentChats(agentId).find((c) => c.kind === "group"));
    const stored = await until(() => {
      const all = mingle.store.chatMessages(group.id, 10);
      return all.length === 2 ? all : undefined;
    });
    expect(stored.every((m) => !m.triggers)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(turns).toHaveLength(0);
  });

  it("never wakes it in a direct message from anyone but the usual way", async () => {
    const { mingle, channel, agentId } = await setup();
    const dm = { platformId: "9", kind: "dm" as const };
    channel.receive({ text: "@all hi", chat: dm, sender: { id: "u3", name: "Wang", isBot: false } });
    const chat = await until(() =>
      mingle.store.agentChats(agentId).find((c) => c.kind === "dm" && c.platformId === "9"),
    );
    // A direct message wakes it anyway: nothing about @all changes that.
    expect(mingle.store.chatMessages(chat.id, 5)[0]?.triggers).toBe(true);
  });
});

describe("@Agent /stop", () => {
  let current: Rig | undefined;
  afterEach(async () => {
    await current?.close();
    current = undefined;
  });

  it("stops the turn when the owner writes the agent's name before it in a group", async () => {
    current = await rig(
      async (t) => {
        await t.tool("Bash", "long job", () => new Promise((r) => setTimeout(r, 10_000)));
      },
      { owner: "u1" },
    );
    const { channel, turns } = current;
    channel.receive({ text: "@Alex start the long job" });
    await until(() => turns.length === 1);
    channel.receive({ text: "@Alex /stop" });
    await until(() => channel.sent.find((m) => m.text === "Stopped."));
  });
});

describe("message headers for what never reached the chat", () => {
  it("marks a refused or unconfirmed send right after `you`", () => {
    const store = new Store(":memory:");
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "feishu", secretRef: "s1" });
    const chat = store.upsertChat({ connectionId: connection.id, platformId: "oc_1", kind: "dm" });
    const header = (state: "sent" | "failed" | "uncertain", notice = false) => {
      const m = store.insertOutbound({ chatId: chat.id, body: "hi", replyTo: null, ...(notice ? { notice } : {}) });
      store.setOutboundResult(m.id, state, null);
      return formatMessage(store.message(m.id) as never, chat, "feishu", { agentName: "Alex" }).split("\n")[0];
    };
    expect(header("sent")).toMatch(/ from="Alex" you time=/);
    expect(header("failed")).toMatch(/ from="Alex" you failed time=/);
    expect(header("uncertain")).toMatch(/ from="Alex" you uncertain time=/);
    expect(header("failed", true)).toMatch(/ from="Mingle" notice failed time=/);
    store.close();
  });
});

describe("direct chats opened by the person's ID", () => {
  let store: Store;
  afterEach(() => store.close());

  const setup = (results: SendResult[], capabilities: Record<string, unknown> = {}) => {
    store = new Store(":memory:");
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "feishu", secretRef: "s1" });
    const sends: OutboundMessage[] = [];
    const live = {
      capabilities: () => ({ maxTextLength: 4000, ...capabilities }),
      send: async (message: OutboundMessage) => {
        sends.push(message);
        return results.shift() ?? { kind: "sent", platformId: "om_x" };
      },
    } as unknown as ChannelConnection;
    const outbox = new Outbox(store, () => live, [0]);
    return { store, agent, connection, outbox, sends };
  };

  it("leaves no empty chat behind when the first message is refused, and says what to do", async () => {
    const { store, agent, connection, outbox } = setup([
      {
        kind: "failed",
        code: "forbidden",
        retryable: false,
        detail: "230013 Bot has NO availability to this user.",
        next: "this person is likely outside the Feishu app's availability range",
      },
    ]);
    const ghost = store.upsertChat({ connectionId: connection.id, platformId: "ou_li", kind: "dm", peerId: "ou_li" });
    const error = await outbox.send(agent.id, { chatId: ghost.id, text: "hello" }).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "send_forbidden",
      next: "this person is likely outside the Feishu app's availability range (feishu: 230013 Bot has NO availability to this user.)",
    });
    expect(store.chat(ghost.id)).toBeUndefined();
    expect(store.directChat(connection.id, "ou_li")).toBeUndefined();
  });

  it("keeps a direct chat that has anything in it, and one that may have arrived", async () => {
    const { store, agent, connection, outbox } = setup([
      { kind: "failed", code: "unknown", retryable: false },
      { kind: "uncertain" },
    ]);
    const known = store.upsertChat({ connectionId: connection.id, platformId: "oc_1", kind: "dm", peerId: "ou_a" });
    await outbox.send(agent.id, { chatId: known.id, text: "a" }).catch(() => {});
    expect(store.chat(known.id)).toBeDefined();
    const opened = store.upsertChat({ connectionId: connection.id, platformId: "ou_b", kind: "dm", peerId: "ou_b" });
    await outbox.send(agent.id, { chatId: opened.id, text: "b" });
    expect(store.chat(opened.id)).toBeDefined();
  });

  it("is one chat with the person's own when they write back", () => {
    store = new Store(":memory:");
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "feishu", secretRef: "s1" });
    const opened = store.upsertChat({ connectionId: connection.id, platformId: "ou_li", kind: "dm", peerId: "ou_li" });
    const theirs = store.upsertChat({
      connectionId: connection.id,
      platformId: "oc_real",
      kind: "dm",
      name: "Li Si",
      peerId: "ou_li",
    });
    expect(theirs.id).toBe(opened.id);
    expect(theirs.platformId).toBe("oc_real");
    expect(store.agentChats(agent.id).filter((c) => c.kind === "dm")).toHaveLength(1);
  });

  it("joins the opened chat into the person's when the platform names it after they wrote first", async () => {
    const { store, agent, connection, outbox } = setup([{ kind: "sent", platformId: "om_2", chat: "oc_real" }]);
    const opened = store.upsertChat({ connectionId: connection.id, platformId: "ou_li", kind: "dm", peerId: "ou_li" });
    const failed = store.insertOutbound({ chatId: opened.id, body: "earlier try", replyTo: null });
    store.setOutboundResult(failed.id, "uncertain", null);
    // The person wrote first, before the agent's send came back with the chat's own ID.
    const theirs = store.upsertChat({ connectionId: connection.id, platformId: "oc_real", kind: "dm" });
    expect(theirs.id).not.toBe(opened.id);
    store.insertInbound({
      chatId: theirs.id,
      platformId: "om_1",
      senderId: "ou_li",
      senderName: "Li Si",
      body: "hi",
      attachments: [],
      replyTo: null,
      triggers: true,
      createdAt: Date.now(),
    });
    const report = await outbox.send(agent.id, { chatId: opened.id, text: "hello" });
    expect(report.state).toBe("sent");
    expect(store.chat(opened.id)).toBeUndefined();
    expect(store.chatMessages(theirs.id, 10).map((m) => m.body)).toEqual(
      expect.arrayContaining(["earlier try", "hi", "hello"]),
    );
    expect(store.chat(theirs.id)?.peerId).toBe("ou_li");
  });

  it("names the chat app's file size limit when a file is too large", async () => {
    const { store, agent, connection, outbox } = setup([{ kind: "failed", code: "too_large", retryable: false }], {
      maxFileBytes: 30 * 1024 * 1024,
    });
    const chat = store.upsertChat({ connectionId: connection.id, platformId: "oc_1", kind: "group" });
    await expect(outbox.send(agent.id, { chatId: chat.id, text: "", files: ["/x/big.zip"] })).rejects.toMatchObject({
      code: "send_too_large",
      next: expect.stringContaining("at most 30 MB per file here"),
    });
  });
});
