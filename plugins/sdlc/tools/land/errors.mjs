export class Refusal extends Error {}

export class LockBusy extends Error {
  constructor(holder) {
    super(`merge lock is held${holder?.branch ? ` by ${holder.branch}` : ""}${holder?.pid ? ` (pid ${holder.pid} on ${holder.host})` : ""}`);
    this.holder = holder ?? null;
  }
}

export const HINT = "hint: run /sdlc:doctor";

export const gitFail = (r) => new Refusal(`${r.stderr || r.stdout || "git failed"}\n${HINT}`);
