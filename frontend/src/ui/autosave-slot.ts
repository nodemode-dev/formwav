const RUN = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
let turn: Promise<unknown> = Promise.resolve();

function send(method: string, run: string, body?: unknown): Promise<Response> {
  return fetch(`/api/autosave?run=${run}`, { method, headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
}

function inTurn(work: () => Promise<Response>): Promise<boolean> {
  const next = turn.then(work).then((res) => res.ok);
  turn = next.catch(() => undefined);
  return next;
}

export const keepWork = (body: unknown): Promise<boolean> => inTurn(() => send("PUT", RUN, body));
export const dropWork = (run = RUN): Promise<boolean> => inTurn(() => send("DELETE", run));
