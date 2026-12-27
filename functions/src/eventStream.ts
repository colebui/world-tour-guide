// Server-sent events: a reply that comes bit by bit, each piece as `data: {json}`.
import type { Response } from "express";

export function eventStream(res: Response) {
  /**
   * Starts the reply before there is anything to say. When nothing comes for a while, the app takes the connection for
   * dead and asks again, and an answer of the trip planner would be written twice.
   */
  const begin = () => {
    if (res.headersSent) return;
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("X-Accel-Buffering", "no");
    res.write(": started\n\n"); // a comment, which every reader skips. Headers alone could be held back on the way
  };
  const send = (event: object) => {
    begin();
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  return { begin, send };
}
