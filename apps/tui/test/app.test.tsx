import { EventEmitter } from "node:events";
import { render, type Instance } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/app.js";
import type { ThreadSession } from "../src/session.js";
import { commandApproval } from "./fixtures.js";
import { createFakeSdk, createSession } from "./fake-sdk.js";

class FakeStdout extends EventEmitter {
  readonly isTTY = true;
  columns = 100;
  rows = 30;
  frames: string[] = [];
  write = (frame: string): boolean => {
    this.frames.push(frame);
    return true;
  };
  lastFrame(): string {
    return (this.frames.at(-1) ?? "").replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "");
  }
}

class FakeStdin extends EventEmitter {
  readonly isTTY = true;
  private chunks: string[] = [];
  setRawMode(): this {
    return this;
  }
  setEncoding(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  resume(): this {
    return this;
  }
  read(): string | null {
    return this.chunks.shift() ?? null;
  }
  type(chunk: string): void {
    this.chunks.push(chunk);
    this.emit("readable");
  }
}

const mounted: { instance: Instance; session: ThreadSession }[] = [];
afterEach(() => {
  for (const { instance, session } of mounted.splice(0)) {
    instance.unmount();
    session.dispose();
  }
});

async function tick(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function mount(setup?: (fake: ReturnType<typeof createFakeSdk>) => void) {
  const fake = createFakeSdk();
  setup?.(fake);
  const session = createSession(fake);
  await session.open("thr_1");
  const stdout = new FakeStdout();
  const stdin = new FakeStdin();
  const instance = render(<App session={session} />, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  mounted.push({ instance, session });
  await tick();
  const type = async (...chunks: string[]) => {
    for (const chunk of chunks) {
      stdin.type(chunk);
      await tick();
    }
  };
  return { fake, session, stdout, type };
}

describe("App", () => {
  it("shows the transcript and a status line with the machine and thread", async () => {
    const { stdout } = await mount();
    const frame = stdout.lastFrame();
    expect(frame).toContain("rows:1");
    expect(frame).toContain("sabar-dev-box");
    expect(frame).toContain("thr_1");
    expect(frame).toContain("12k/200k ctx");
  });

  it("sends a typed prompt on Enter and clears the box", async () => {
    const { fake, stdout, type } = await mount();
    await type("h", "i", "\r");
    expect(fake.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thr_1",
        input: [{ type: "text", text: "hi", mentions: [] }],
      }),
    );
    expect(stdout.lastFrame()).toContain("Reply…");
    expect(stdout.lastFrame()).not.toContain("> hi");
  });

  it("adds a line instead of sending after a trailing backslash", async () => {
    const { fake, type } = await mount();
    await type("a", "\\", "\r", "b");
    expect(fake.threads.send).not.toHaveBeenCalled();
    await type("\r");
    expect(fake.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [{ type: "text", text: "a\nb", mentions: [] }],
      }),
    );
  });

  it("adds a line on Shift+Enter (kitty protocol) and Option+Enter", async () => {
    const { fake, type } = await mount();
    await type("a", "\u001b[13;2u", "b", "\u001b\r", "c");
    expect(fake.threads.send).not.toHaveBeenCalled();
    await type("\r");
    expect(fake.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [{ type: "text", text: "a\nb\nc", mentions: [] }],
      }),
    );
  });

  it("answers an approval with a single key", async () => {
    const { fake, stdout, type } = await mount((sdk) =>
      sdk.setInteractions([commandApproval()]),
    );
    expect(stdout.lastFrame()).toContain("rm -rf build");
    expect(stdout.lastFrame()).toContain("y allow once");
    await type("y");
    expect(fake.threads.interactions.resolve).toHaveBeenCalledWith({
      threadId: "thr_1",
      interactionId: "int_command",
      resolution: expect.objectContaining({ decision: "allow_once" }),
    });
  });

  it("opens help with /help and closes it with a key", async () => {
    const { fake, stdout, type } = await mount();
    await type("/help", "\r");
    expect(stdout.lastFrame()).toContain("/move <machine> [path]");
    expect(fake.threads.send).not.toHaveBeenCalled();
    await type("x");
    expect(stdout.lastFrame()).not.toContain("/move <machine> [path]");
  });

  it("stops a running turn with Esc", async () => {
    const { fake, type } = await mount((sdk) => sdk.setThreadStatus("active"));
    await type("\u001b");

    await new Promise((resolve) => setTimeout(resolve, 100));
    await tick();
    expect(fake.threads.stop).toHaveBeenCalledWith({ threadId: "thr_1" });
  });

  it("shows the working line while a turn runs", async () => {
    const { stdout } = await mount((sdk) => sdk.setThreadStatus("active"));
    expect(stdout.lastFrame()).toContain("Working…");
    expect(stdout.lastFrame()).toContain("esc to interrupt");
  });

  it("suggests commands as you type / and runs one with Enter", async () => {
    const { stdout, type } = await mount();
    await type("/");
    expect(stdout.lastFrame()).toContain("/help");
    await type("r", "e");
    expect(stdout.lastFrame()).toContain("/review");
    await type("\u007f", "\u007f");
    await type("m", "o", "d");
    expect(stdout.lastFrame()).toContain("/model");
    await type("\r");
    expect(stdout.lastFrame()).toContain("Model for your next message");
    expect(stdout.lastFrame()).toContain("Opus");
    await type("\r");
    expect(stdout.lastFrame()).toContain("Reasoning effort for Opus");
    await type("\u001b[A", "\r");
    expect(stdout.lastFrame()).toContain(
      "Your next message uses Opus with low effort.",
    );
    expect(stdout.lastFrame()).toContain("opus low");
  });

  it("submits an agent command picked from the list", async () => {
    const { fake, type } = await mount();
    await type("/", "r", "e", "v", "\r");
    expect(fake.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [
          {
            type: "text",
            text: "/review",
            mentions: [
              expect.objectContaining({
                resource: expect.objectContaining({
                  kind: "command",
                  name: "review",
                }),
              }),
            ],
          },
        ],
      }),
    );
  });

  it("completes @ paths and sends them as mentions", async () => {
    const { fake, stdout, type } = await mount();
    await type("@", "s", "r", "c");
    await new Promise((resolve) => setTimeout(resolve, 200));
    await tick();
    expect(stdout.lastFrame()).toContain("@src/index.ts");
    await type("\t", "\r");
    expect(fake.threads.send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [
          {
            type: "text",
            text: "@src/index.ts ",
            mentions: [
              expect.objectContaining({
                start: 0,
                end: 13,
                resource: expect.objectContaining({
                  kind: "path",
                  path: "src/index.ts",
                }),
              }),
            ],
          },
        ],
      }),
    );
  });

  it("cycles the mode with Shift+Tab", async () => {
    const { stdout, type } = await mount();
    expect(stdout.lastFrame()).toContain("⏵ accept edits");
    await type("\u001b[Z");
    expect(stdout.lastFrame()).toContain("⏵⏵ auto");
    await type("\u001b[Z", "\u001b[Z");
    expect(stdout.lastFrame()).toContain("⏸ plan mode");
  });

  it("edits the last message after Esc Esc", async () => {
    const { fake, stdout, type } = await mount();
    await type("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await type("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await tick();
    expect(stdout.lastFrame()).toContain("Editing your last message");
    expect(stdout.lastFrame()).toContain("message 0");
    await type("!", "\r");
    expect(fake.threads.editMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        input: [{ type: "text", text: "message 0!", mentions: [] }],
      }),
    );
  });

  it("asks before exiting on the first Ctrl+C", async () => {
    const { stdout, type } = await mount();
    await type("\u0003");
    expect(stdout.lastFrame()).toContain("Press Ctrl+C again to exit.");
  });
});
