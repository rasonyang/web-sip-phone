import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDiag, getDiagEntries } from "../../src/offscreen/diag-log.js";
import { MockTransport } from "./mock-transport.js";
import { FakeSDH } from "./fake-sdh.js";
import { ackFor, header, inDialogRequest, learnClientTag, notify, replyTo, serverInvite } from "./sip-fixtures.js";
import { readyHarness } from "./harness.js";

vi.mock("../../src/offscreen/media.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMicPermission: () => Promise.resolve("granted" as const)
}));

beforeEach(() => {
  MockTransport.instances = [];
  FakeSDH.created = [];
  clearDiag();
});

const settle = () => new Promise((r) => setTimeout(r, 60));

async function ringingCall() {
  const h = await readyHarness();
  const { raw, dialog } = serverInvite({ user: "1001", domain: "voice.example.com" });
  const sent = () => h.transport().sent;
  const before = sent().length;
  h.transport().deliver(raw);
  learnClientTag(await h.sentRequest("SIP/2.0 180", before), dialog);
  // SIP.js sends the 180 a few microtasks before it hands over the call; a talk in between is lost.
  await vi.waitFor(() => expect(h.ringing()).toBe(true));
  /** Delivers a message and returns everything the phone sends to it. */
  const deliver = async (message: string) => {
    const at = sent().length;
    h.transport().deliver(message);
    await settle();
    return sent().slice(at);
  };
  /** Sends a REFER and returns the status code or the method of everything the phone sends to it. */
  const refer = async () => {
    const sentNow = await deliver(
      inDialogRequest(dialog, "REFER" as never, { extraHeaders: ["Refer-To: <sip:9999@voice.example.com>"] })
    );
    return sentNow.map((m) => /^(?:SIP\/2\.0 )?(\w+)/.exec(m)?.[1]);
  };
  return { h, dialog, deliver, refer };
}

async function activeCall() {
  const { h, dialog, deliver, refer } = await ringingCall();
  const answered = await deliver(notify(dialog, "talk"));
  await deliver(ackFor(answered.find((m) => m.startsWith("SIP/2.0 200") && /INVITE/.test(header(m, "CSeq")))!, dialog));
  /** Sends the event, accepts the re-INVITE, and returns the direction it asked for. */
  const change = async (event: "talk" | "hold") => {
    const invite = (await deliver(notify(dialog, event))).find((m) => m.startsWith("INVITE "));
    if (!invite) return undefined;
    await deliver(replyTo(invite, 200, "OK", { toTag: dialog.serverTag, body: invite.split("\r\n\r\n")[1] }));
    return /a=(send\w+|recvonly|inactive)/.exec(invite)?.[1];
  };
  return { h, dialog, deliver, change, refer };
}

describe("a REFER in a call", () => {
  it("control: hold and talk without a REFER", async () => {
    const c = await activeCall();
    expect(await c.change("hold")).toBe("sendonly");
    expect(await c.change("talk")).toBe("sendrecv");
  });

  it("control: is refused by SIP.js while the phone rings, which goes on ringing", async () => {
    const c = await ringingCall();
    const statuses = c.h.statuses.length;
    expect(await c.refer()).toEqual(["480"]);
    expect(c.h.statuses).toHaveLength(statuses);
    expect(c.h.ringing()).toBe(true);
  });

  it("is refused in an active call, and changes nothing", async () => {
    const c = await activeCall();
    const statuses = c.h.statuses.length;
    expect(await c.refer()).toEqual(["603"]);
    expect(c.h.statuses).toHaveLength(statuses);
    expect(c.h.last().callInProgress).toBe(true);
    expect(await c.change("hold")).toBe("sendonly");
    expect(await c.change("talk")).toBe("sendrecv");
  });

  it("is refused in a held call, which can be resumed", async () => {
    const c = await activeCall();
    expect(await c.change("hold")).toBe("sendonly");
    const statuses = c.h.statuses.length;
    expect(await c.refer()).toEqual(["603"]);
    expect(c.h.statuses).toHaveLength(statuses);
    expect(c.h.last().callInProgress).toBe(true);
    expect(await c.change("talk")).toBe("sendrecv");
  });

  it("is refused each time", async () => {
    const c = await activeCall();
    expect(await c.refer()).toEqual(["603"]);
    expect(await c.refer()).toEqual(["603"]);
  });

  it("leaves one line in the log, without the target", async () => {
    const c = await activeCall();
    const lines = getDiagEntries().length;
    await c.refer();
    const added = getDiagEntries().slice(lines);
    expect(added).toHaveLength(1);
    expect(added[0].message).toContain("REFER refused");
    expect(JSON.stringify(added)).not.toContain("9999");
  });
});
