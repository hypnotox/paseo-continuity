import { describe, expect, it, vi } from "vitest";
import { type Delivery, type DeliveryAgent, deliver, newDelivery } from "../server/delivery.ts";
import { fakeAgent } from "./fake-agent.ts";

function fixture() {
  const { agent, state } = fakeAgent();
  let delivery = newDelivery("resume", "notes");
  const save = vi.fn(async (value: Delivery) => {
    delivery = value;
  });
  const attempt = (seconds = 0) =>
    deliver(agent as unknown as DeliveryAgent, delivery, save, delivery.startedAt + seconds * 1000);
  const id = delivery.messageId;
  return { agent, state, id, save, attempt, current: () => delivery };
}

describe("durable delivery", () => {
  it("writes the exact message and stable ID before sending, confirms only after it leaves the queue for the timeline", async () => {
    const { agent, state, attempt, id, current } = fixture();
    const send = agent.send;
    const spy = vi.spyOn(agent, "send").mockImplementation(async (text, options) => {
      expect(current()).toMatchObject({ text, attempts: 1, messageId: options?.messageId });
      await send(text, options);
    });
    expect(await attempt()).toBe("waiting");
    expect(state.queue[0]).toMatchObject({ text: "notes", id, behavior: "queue" });
    state.timeline.push({ turnId: "turn2", text: "notes", messageId: id });
    expect(await attempt(1)).toBe("waiting");
    state.queue = [];
    expect(await attempt(2)).toBe("confirmed");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("accepts a batched user row's client ID and reads past an unrelated tail", async () => {
    const { agent, attempt, id, state } = fixture();
    await attempt();
    state.queue = [];
    const refetch = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [{ item: { type: "user_message", text: "notes", messageId: "other" } }],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 16 },
      })
      .mockResolvedValueOnce({
        entries: [{ turnId: "t", item: { type: "user_message", clientMessageId: id } }],
      });
    Object.assign(agent.timeline, { refetch });
    expect(await attempt(1)).toBe("confirmed");
    expect(refetch).toHaveBeenLastCalledWith(
      expect.objectContaining({ direction: "before", cursor: { epoch: "e", seq: 16 } }),
    );
  });

  it("retries a rejected send just once using the same ID, even across a restart", async () => {
    const { agent, attempt, id } = fixture();
    const spy = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    expect(await attempt()).toBe("waiting");
    expect(await attempt(1)).toBe("waiting");
    expect(await attempt(5)).toBe("waiting");
    expect(await attempt(10)).toBe("failed");
    expect(spy.mock.calls.map(([, options]) => options?.messageId)).toEqual([id, id]);
  });

  it("does not resend after a send error if the first attempt actually arrived", async () => {
    const { agent, attempt, state, id } = fixture();
    const spy = vi.spyOn(agent, "send").mockRejectedValueOnce(new Error("lost reply"));
    await attempt();
    state.timeline.push({ turnId: "turn2", text: "notes", messageId: id });
    expect(await attempt(10)).toBe("confirmed");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not resend on ambiguous evidence or guess by identical text", async () => {
    const { agent, attempt, state } = fixture();
    const spy = vi.spyOn(agent, "send");
    await attempt();
    state.queue = [];
    state.timeline.push({ turnId: "turn2", text: "notes", messageId: "user" });
    expect(await attempt(2)).toBe("waiting");
    expect(await attempt(60)).toBe("unconfirmed");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("does not cross a held queue or force a stalled one", async () => {
    const { agent, attempt, state } = fixture();
    const spy = vi.spyOn(agent, "send");
    const list = agent.queue.list;
    agent.queue.list = async () => ({ ...(await list()), held: true });
    expect(await attempt()).toBe("blocked");
    expect(spy).not.toHaveBeenCalled();
    agent.queue.list = list;
    await attempt();
    expect(await attempt(15)).toBe("waiting");
    expect(await attempt(3600)).toBe("stalled");
    expect(state.queue).toHaveLength(1);
  });

  it("does not attempt delivery when saving the ID failed", async () => {
    const { agent, attempt, save } = fixture();
    const spy = vi.spyOn(agent, "send");
    save.mockRejectedValueOnce(new Error("storage"));
    await expect(attempt()).rejects.toThrow("storage");
    expect(spy).not.toHaveBeenCalled();
  });
});
