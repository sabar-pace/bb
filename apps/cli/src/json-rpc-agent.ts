import { createInterface } from "node:readline";
import { spawnHostProcess } from "@bb/process-utils";

export interface JsonRpcAgent {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string): void;
  notifications: { method: string; params: unknown }[];
}

const REQUEST_TIMEOUT_MS = 60_000;

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

export async function withJsonRpcAgent<T>(
  args: { command: string; args: string[]; cwd: string },
  run: (agent: JsonRpcAgent) => Promise<T>,
): Promise<T> {
  const child = spawnHostProcess(args.command, args.args, {
    cwd: args.cwd,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const { stdin, stdout } = child;
  if (!stdin || !stdout) {
    throw new Error(`Could not start ${args.command}`);
  }
  const pending = new Map<
    number | string,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  let failure: Error | null = null;
  const fail = (error: Error) => {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.once("error", fail);
  child.once("exit", (code) =>
    fail(new Error(`${args.command} exited early (code ${code ?? "none"})`)),
  );
  stdin.on("error", fail);
  const send = (message: object) =>
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const notifications: JsonRpcAgent["notifications"] = [];
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  lines.on("line", (line) => {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.method !== undefined) {
      if (message.id === undefined) {
        notifications.push({ method: message.method, params: message.params });
      } else {
        send({
          id: message.id,
          error: { code: -32601, message: "Not supported" },
        });
      }
      return;
    }
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error !== undefined) {
      waiter?.reject(new Error(message.error.message ?? "Request failed"));
    } else {
      waiter?.resolve(message.result);
    }
  });
  let nextId = 0;
  const agent: JsonRpcAgent = {
    notifications,
    notify: (method) => void send({ method }),
    request: (method, params) =>
      new Promise((resolve, reject) => {
        if (failure !== null) {
          reject(failure);
          return;
        }
        nextId += 1;
        const id = nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${args.command} did not answer ${method} in time`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        send({ id, method, params });
      }),
  };
  try {
    return await run(agent);
  } finally {
    lines.close();
    child.kill();
  }
}
