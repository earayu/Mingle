import { afterEach, describe, expect, it } from "vitest";
import type { ChannelConnection, OutboundMessage, SendResult } from "../src/channels/channel.ts";
import { MingleError } from "../src/core/errors.ts";
import { Outbox } from "../src/core/outbox.ts";
import { Store } from "../src/store/store.ts";

describe("outbox with files", () => {
  let store: Store;
  afterEach(() => store.close());

  /** A connection that answers each send with the next scripted result. */
  const setup = (results: SendResult[]) => {
    store = new Store(":memory:");
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "slack", secretRef: "s1" });
    const chat = store.upsertChat({ connectionId: connection.id, platformId: "D1", kind: "dm" });
    const sends: OutboundMessage[] = [];
    const live = {
      capabilities: () => ({ maxTextLength: 4000 }),
      send: async (message: OutboundMessage) => {
        sends.push(message);
        return results.shift() ?? { kind: "sent", platformId: "unused" };
      },
    } as unknown as ChannelConnection;
    const outbox = new Outbox(store, () => live, [0, 0, 0]);
    const send = () => outbox.send(agent.id, { chatId: chat.id, text: "Attached.", files: ["/x/smoke-result.txt"] });
    return { sends, send, chatId: chat.id };
  };

  it("retries only the file once the text is out", async () => {
    const { sends, send, chatId } = setup([
      { kind: "failed", code: "unknown", retryable: true, textSent: { platformId: "5.0" } },
      { kind: "sent", platformId: "file-1" },
    ]);
    const report = await send();
    expect(sends.map((m) => m.text)).toEqual(["Attached.", ""]);
    expect(sends[1]?.files).toEqual([{ path: "/x/smoke-result.txt" }]);
    expect(report.state).toBe("sent");
    expect(store.chatMessages(chatId, 10)[0]).toMatchObject({ state: "sent", platformId: "5.0" });
  });

  it("says the text was delivered when the file never goes out, with the platform's reason", async () => {
    const { sends, send, chatId } = setup([
      {
        kind: "failed",
        code: "forbidden",
        retryable: false,
        detail: "file_uploads_disabled",
        textSent: { platformId: "5.0" },
      },
    ]);
    const error = await send().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MingleError);
    expect((error as MingleError).code).toBe("send_forbidden");
    expect((error as MingleError).next).toMatch(
      /^the text was delivered but the file was not \(slack: file_uploads_disabled\)/,
    );
    expect((error as MingleError).next).toContain("Do not send the text again");
    expect(sends).toHaveLength(1);
    // The text is recorded as sent, not failed, so the activity log matches what the person sees.
    expect(store.chatMessages(chatId, 10)[0]).toMatchObject({ state: "sent", platformId: "5.0" });
  });

  it("names the platform's reason when nothing was sent", async () => {
    const { send } = setup([{ kind: "failed", code: "unknown", retryable: false, detail: "invalid_arguments" }]);
    await expect(send()).rejects.toMatchObject({
      code: "send_unknown",
      next: "the message was not sent; try again shortly (slack: invalid_arguments)",
    });
  });
});

describe("outbound platform ids", () => {
  it("keeps the outcome without the id when the platform reports a duplicate", () => {
    const store = new Store(":memory:");
    const agent = store.createAgent({ name: "Alex", slug: "alex", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "slack", secretRef: "s1" });
    const chat = store.upsertChat({ connectionId: connection.id, platformId: "D1", kind: "dm" });
    const first = store.insertOutbound({ chatId: chat.id, body: "a", replyTo: null });
    store.setOutboundResult(first.id, "sent", "dup-1");
    const second = store.insertOutbound({ chatId: chat.id, body: "b", replyTo: null });
    store.setOutboundResult(second.id, "sent", "dup-1");
    expect(store.message(second.id)).toMatchObject({ state: "sent", platformId: null });
    store.close();
  });
});

/** `@name` in what the agent writes turning into a real mention (docs/spec.md 4.2, MING-308). */
describe("outbox mentions", () => {
  let store: Store;
  afterEach(() => store.close());

  const setup = (options: { roster?: (add: () => void) => void } = {}) => {
    store = new Store(":memory:");
    const agent = store.createAgent({ name: "Cat", slug: "cat", harness: "scripted" });
    const connection = store.createConnection({ agentId: agent.id, platform: "feishu", secretRef: "s1" });
    const chat = store.upsertChat({ connectionId: connection.id, platformId: "oc_new", kind: "group" });
    const sends: OutboundMessage[] = [];
    const live = {
      capabilities: () => ({ maxTextLength: 4000, mentions: true, listMembers: true }),
      send: async (message: OutboundMessage) => {
        sends.push(message);
        return { kind: "sent", platformId: `om_${sends.length}` };
      },
      // As Feishu: an app ID (cli_…) cannot stand in a mention.
      mentionable: (id: string) => !id.startsWith("cli_"),
    } as unknown as ChannelConnection;
    let reads = 0;
    const roster = options.roster
      ? async () => {
          reads++;
          options.roster?.(() => store.touchContact(connection.id, "ou_ying", "Ying"));
          return true;
        }
      : undefined;
    const outbox = new Outbox(store, () => live, [0], undefined, undefined, undefined, roster);
    const send = (text: string) => outbox.send(agent.id, { chatId: chat.id, text });
    return { sends, send, connection, reads: () => reads };
  };

  it("mentions the open_id when an old app ID shares the name, before either spoke here", async () => {
    const { sends, send, connection } = setup();
    // Stored by earlier versions from Feishu's bot list, and learned for real in another group.
    store.touchContact(connection.id, "cli_chick", "Chick");
    store.touchContact(connection.id, "ou_chick", "Chick");
    const report = await send("@Chick over to you");
    expect(sends[0]?.mentions).toEqual([{ id: "ou_chick", name: "Chick" }]);
    expect(report.unmatched).toEqual([]);
  });

  it("never mentions an app ID, even when it is the only one with the name", async () => {
    const { sends, send, connection } = setup();
    store.touchContact(connection.id, "cli_chick", "Chick");
    const report = await send("@Chick over to you");
    expect(sends[0]?.mentions).toBeUndefined();
    expect(report.unmatched).toEqual(["@Chick"]);
  });

  it("reads the group's members once when a name matches nobody yet", async () => {
    const { sends, send, reads } = setup({ roster: (add) => add() });
    const report = await send("@Ying please review");
    expect(reads()).toBe(1);
    expect(sends[0]?.mentions).toEqual([{ id: "ou_ying", name: "Ying" }]);
    expect(report.mentioned).toHaveLength(1);
    // Matched names need no read.
    await send("@Ying thanks");
    expect(reads()).toBe(1);
  });
});
