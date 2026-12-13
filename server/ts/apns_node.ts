/** Node transport for push.ts: Apple's push service speaks only HTTP/2, which
 * Node's fetch does not negotiate. One short-lived session per request; a
 * household sends a handful of pushes a day.
 */
import { connect } from "node:http2";
import type { ApnsSend } from "./push.ts";

const TIMEOUT_MS = 10_000;

export const apnsSendNode: ApnsSend = (origin, path, headers, body) =>
  new Promise((resolve, reject) => {
    const session = connect(origin);
    const fail = (error: Error) => {
      session.destroy();
      reject(error);
    };
    session.once("error", fail);
    const stream = session.request({
      ":method": "POST",
      ":path": path,
      ...headers,
    });
    stream.setTimeout(TIMEOUT_MS, () => {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      fail(error);
    });
    let status = 0,
      text = "";
    stream.once("response", (reply) => {
      status = Number(reply[":status"]);
    });
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => (text += chunk));
    stream.once("error", fail);
    stream.once("end", () => {
      session.close();
      let reason: string | undefined;
      try {
        reason = JSON.parse(text).reason;
      } catch {
        /* Success has an empty body. */
      }
      resolve({ status, reason });
    });
    stream.end(body);
  });
