import type { Session } from "sip.js";
import { type Dialog, type IncomingResponse, NonInviteClientTransaction, UserAgentClient } from "sip.js/lib/core/index.js";

/**
 * Asks the other side whether it still has the call, and reports the status code of its final
 * answer. SIP.js reports 408 itself if none comes.
 *
 * The request is an UPDATE without a session description, for which SIP.js has no method of its
 * own. It does not touch the media, and a side that no longer has the call answers 481. An INFO
 * would not do: FreeSWITCH answers it with 200 also after the call has ended.
 */
export function askForDialog(session: Session, onAnswer: (statusCode: number | undefined) => void): void {
  const { dialog, userAgent } = session;
  if (!dialog) {
    throw new Error("Session dialog undefined.");
  }
  // Every session dialog of SIP.js is a Dialog; its interface only does not say so.
  const message = (dialog as unknown as Dialog).createOutgoingRequestMessage("UPDATE", {
    extraHeaders: [`Contact: ${userAgent.contact.toString()}`]
  });
  const answer = (r: IncomingResponse): void => onAnswer(r.message.statusCode);
  new UserAgentClient(NonInviteClientTransaction, userAgent.userAgentCore, message, {
    onAccept: answer,
    onRedirect: answer,
    onReject: answer
  });
}
