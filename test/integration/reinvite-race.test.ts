import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockTransport } from "./mock-transport.js";
import { FakeSDH } from "./fake-sdh.js";
import { ackFor, FAKE_SDP, header, inDialogRequest, notify, replyTo, serverInvite } from "./sip-fixtures.js";
import { readyHarness } from "./harness.js";

vi.mock("../../src/offscreen/media.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMicPermission: () => Promise.resolve("granted" as const)
}));

beforeEach(() => {
  MockTransport.instances = [];
  FakeSDH.created = [];
});

const settle = () => new Promise((r) => setTimeout(r, 60));

async function activeCall() {
  const h = await readyHarness();
  const { raw, dialog } = serverInvite({
    user: "1001",
    domain: "voice.example.com",
    callInfo: "<sip:voice.example.com>;answer-after=0"
  });
  const sent = () => h.transport().sent;
  const before = sent().length;
  h.transport().deliver(raw);
  const ok = await vi.waitFor(() => {
    const m = sent().slice(before).find((x) => x.startsWith("SIP/2.0 200"));
    expect(m).toBeDefined();
    return m!;
  });
  h.transport().deliver(ackFor(ok, dialog));
  await vi.waitFor(() => expect(h.last().callInProgress).toBe(true));

  /** Delivers the event and returns the position in `sent` before it. */
  const event = async (e: "talk" | "hold") => {
    const at = sent().length;
    h.transport().deliver(notify(dialog, e));
    await settle();
    return at;
  };
  /** The direction of every re-INVITE sent since `from`. */
  const reInvites = (from: number) =>
    sent().slice(from).filter((x) => x.startsWith("INVITE ")).map((x) => /a=(send\w+|recvonly|inactive)/.exec(x)?.[1]);
  const pending = (from: number) => h.sentRequest("INVITE", from);
  const answer = async (invite: string, code = 200, reason = "OK") => {
    const at = sent().length;
    const body = code === 200 ? { body: invite.split("\r\n\r\n")[1] } : {};
    const contact = code === 302 ? { contact: "<sip:elsewhere@mock.invalid;transport=wss>" } : {};
    h.transport().deliver(replyTo(invite, code, reason, { toTag: dialog.serverTag, ...body, ...contact }));
    await h.sentRequest("ACK", at);
    await settle();
  };
  await event("talk"); // DIALING -> ACTIVE
  return { h, dialog, sent, event, reInvites, pending, answer };
}

describe("talk and hold around a pending re-INVITE", () => {
  it("control: resume after the hold's re-INVITE is finished", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    expect(c.reInvites(await c.event("talk"))).toEqual(["sendrecv"]);
  });

  it("A: resume while the hold's re-INVITE is pending", async () => {
    const c = await activeCall();
    const hold = await c.pending(await c.event("hold"));
    const at = await c.event("talk");
    await c.answer(hold);
    expect(c.reInvites(at)).toEqual(["sendrecv"]);
  });

  it("B: hold while the resume's re-INVITE is pending", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    const resume = await c.pending(await c.event("talk"));
    const at = await c.event("hold");
    await c.answer(resume);
    expect(c.reInvites(at)).toEqual(["sendonly"]);
  });

  it("C: resume again after the first one was refused with 491", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    await c.answer(await c.pending(await c.event("talk")), 491, "Request Pending");
    expect(c.reInvites(await c.event("talk"))).toEqual(["sendrecv"]);
  });

  // This and the next one prove the SIP.js release (rasonyang/SIP.js#6): they pass with it alone.
  it("D: hold again, and resume, after the first hold was redirected with 302", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")), 302, "Moved Temporarily");
    expect(FakeSDH.created.at(-1)!.rollbacks).toBe(1); // without it the call has no audio
    const at = await c.event("hold");
    expect(c.reInvites(at)).toEqual(["sendonly"]);
    await c.answer(await c.pending(at));
    expect(c.reInvites(await c.event("talk"))).toEqual(["sendrecv"]);
  });

  it("E: resume again after the first one was redirected with 302", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    await c.answer(await c.pending(await c.event("talk")), 302, "Moved Temporarily");
    expect(FakeSDH.created.at(-1)!.rollbacks).toBe(1);
    expect(c.reInvites(await c.event("talk"))).toEqual(["sendrecv"]);
  });
});

describe("several events during one re-INVITE: the last one counts", () => {
  // Control: passes without the fix too.
  it("control: hold, talk, hold: the call is held, nothing more is sent", async () => {
    const c = await activeCall();
    const at = await c.event("hold");
    await c.event("talk");
    await c.event("hold");
    await c.answer(await c.pending(at));
    expect(c.reInvites(at)).toEqual(["sendonly"]);
  });

  it("hold, talk, hold, talk: one resume", async () => {
    const c = await activeCall();
    const at = await c.event("hold");
    await c.event("talk");
    await c.event("hold");
    await c.event("talk");
    await c.answer(await c.pending(at));
    expect(c.reInvites(at)).toEqual(["sendonly", "sendrecv"]);
  });

  it("hold, talk, and the hold is refused: the call is active as asked, nothing more is sent", async () => {
    const c = await activeCall();
    const at = await c.event("hold");
    await c.event("talk");
    await c.answer(await c.pending(at), 491, "Request Pending");
    expect(c.reInvites(at)).toEqual(["sendonly"]);
    expect(c.reInvites(await c.event("hold"))).toEqual(["sendonly"]);
  });
});

// Control: passes without the fix too.
it("control: a BYE while an event waits: nothing is sent afterwards, and the next INVITE rings", async () => {
  const c = await activeCall();
  const at = await c.event("hold");
  const hold = await c.pending(at);
  await c.event("talk");
  c.h.transport().deliver(inDialogRequest(c.dialog, "BYE"));
  await settle();
  await c.answer(hold, 487, "Request Terminated");
  expect(c.reInvites(at)).toEqual(["sendonly"]);
  c.h.transport().deliver(serverInvite({ user: "1001", domain: "voice.example.com" }).raw);
  await vi.waitFor(() => expect(c.h.ringing()).toBe(true));
});

describe("a re-INVITE of the other side", () => {
  const isFinalInviteResponse = (x: string) => /^SIP\/2\.0 [2-6]/.test(x) && /^CSeq:.*INVITE/im.test(x);

  /** Delivers one; returns the direction in the phone's 200, and what acknowledges it. */
  async function theirs(c: Awaited<ReturnType<typeof activeCall>>) {
    const at = c.sent().length;
    const raw = inDialogRequest(c.dialog, "INVITE" as never, {
      extraHeaders: ["Contact: <sip:freeswitch@mock.invalid;transport=wss>", "Content-Type: application/sdp"],
      body: FAKE_SDP
    });
    c.h.transport().deliver(raw);
    const response = await vi.waitFor(() => {
      const m = c.sent().slice(at).find(isFinalInviteResponse);
      expect(m).toBeDefined();
      return m!;
    });
    expect(response).toMatch(/^SIP\/2\.0 200/);
    const ack = async () => {
      const cseq = header(raw, "CSeq").replace("INVITE", "ACK");
      c.h.transport().deliver(ackFor(response, c.dialog).replace("CSeq: 1 ACK", `CSeq: ${cseq}`));
      await settle();
    };
    return { direction: /a=(send\w+|recvonly|inactive)/.exec(response)?.[1], ack };
  }

  it("control: is answered sendonly while the call is held", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    expect((await theirs(c)).direction).toBe("sendonly");
  });

  // This and the next one prove the SIP.js release (rasonyang/SIP.js#3): they pass with it alone.
  it("is answered sendrecv after a refused hold", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")), 491, "Request Pending");
    expect((await theirs(c)).direction).toBe("sendrecv");
  });

  it("is answered sendonly after a refused resume", async () => {
    const c = await activeCall();
    await c.answer(await c.pending(await c.event("hold")));
    await c.answer(await c.pending(await c.event("talk")), 491, "Request Pending");
    expect((await theirs(c)).direction).toBe("sendonly");
  });

  it("a hold while it is unfinished fails and is not sent later; a repeat works", async () => {
    const c = await activeCall();
    const { ack } = await theirs(c);
    const at = await c.event("hold");
    await ack();
    expect(c.reInvites(at)).toEqual([]);
    expect(c.reInvites(await c.event("hold"))).toEqual(["sendonly"]);
  });
});

it("a hold while the phone's own answer is still being prepared fails; a repeat works once the call is up", async () => {
  const h = await readyHarness();
  const sent = () => h.transport().sent;
  const before = sent().length;
  let open!: () => void;
  FakeSDH.gate = new Promise((r) => (open = r));
  try {
    const { raw, dialog } = serverInvite({
      user: "1001",
      domain: "voice.example.com",
      callInfo: "<sip:voice.example.com>;answer-after=0"
    });
    h.transport().deliver(raw);
    await settle();
    // Only to learn the phone's tag for the NOTIFYs: this ACK is not delivered.
    ackFor(sent().slice(before).find((x) => x.startsWith("SIP/2.0 180"))!, dialog);
    const deliver = async (e: "talk" | "hold") => {
      const at = sent().length;
      h.transport().deliver(notify(dialog, e));
      await settle();
      return sent().slice(at).filter((x) => x.startsWith("INVITE "));
    };
    await deliver("talk"); // DIALING -> ACTIVE
    expect(await deliver("hold")).toEqual([]);

    open();
    const ok = await vi.waitFor(() => {
      const m = sent().slice(before).find((x) => x.startsWith("SIP/2.0 200") && /^CSeq:.*INVITE/im.test(x));
      expect(m).toBeDefined();
      return m!;
    });
    h.transport().deliver(ackFor(ok, dialog));
    await settle();
    const repeat = await deliver("hold");
    expect(repeat).toHaveLength(1);
    expect(repeat[0]).toContain("a=sendonly");
  } finally {
    FakeSDH.gate = null;
  }
});
