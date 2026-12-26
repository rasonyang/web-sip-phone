import { FAKE_SDP } from "./sip-fixtures.js";

type Modifier = (d: RTCSessionDescriptionInit) => Promise<RTCSessionDescriptionInit>;

/** Minimal SDH: no WebRTC in Node. Applies the `hold` option and modifiers so hold/resume SDP is observable. */
export class FakeSDH {
  static created: FakeSDH[] = [];
  /** When set, getDescription() waits on it — models ICE gathering that outlasts a CANCEL. */
  static gate: Promise<void> | null = null;
  lastLocalSdp = "";
  /** How often SIP.js took back an offer. */
  rollbacks = 0;
  peerConnection = undefined; // call-session tolerates a missing peerConnection

  constructor() {
    FakeSDH.created.push(this);
  }

  async getDescription(
    options?: { hold?: boolean },
    modifiers?: Modifier[]
  ): Promise<{ body: string; contentType: string }> {
    await FakeSDH.gate;
    // As the web handler does, in offers and in answers.
    const sdp = options?.hold ? FAKE_SDP.replace("a=sendrecv", "a=sendonly") : FAKE_SDP;
    let desc: RTCSessionDescriptionInit = { type: "offer", sdp };
    for (const m of modifiers ?? []) {
      desc = await m(desc);
    }
    this.lastLocalSdp = desc.sdp ?? "";
    return { body: this.lastLocalSdp, contentType: "application/sdp" };
  }

  setDescription(_sdp: string): Promise<void> {
    return Promise.resolve();
  }

  rollbackDescription(): Promise<void> {
    this.rollbacks++;
    return Promise.resolve();
  }

  hasDescription(contentType: string): boolean {
    return contentType === "application/sdp";
  }

  sendDtmf(): boolean {
    return false;
  }

  close(): void {}
}

export const fakeSdhFactory = () => new FakeSDH() as never;
