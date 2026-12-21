import { expect, it } from "vitest";
import { lines } from "../src/drivers/spawn.ts";
import { CodexDriver } from "../src/drivers/codex.ts";
import type { TurnInput } from "../src/drivers/types.ts";

it("decodes split UTF-8 characters, CRLF, empty lines and unterminated final lines", async () => {
  async function* bytes() { for (const byte of Buffer.from("你\r\n\n好")) yield Buffer.from([byte]); }
  const result = [];
  for await (const line of lines(bytes())) result.push(line);
  expect(result).toEqual(["你", "", "好"]);
});

const turn: TurnInput = { cwd: process.cwd(), runId: "test", prompt: "中文", systemPrompt: "", model: null, effort:null,
  sessionRef:null, accessMode:"read" };
class TestDriver extends CodexDriver {
  constructor(private readonly script: string) { super(process.execPath); }
  override invocation(t: TurnInput) { return { file: process.execPath, args: ["-e", this.script], stdin:t.prompt, cwd:t.cwd }; }
}
it("retains non-JSON raw lines and releases the child", async () => {
  const driver = new TestDriver('console.log("noise"); console.log(\'{"type":"turn.started"}\'); setInterval(()=>{},1000)');
  const stream = driver.runTurn(turn);
  expect((await stream.next()).value).toEqual({kind:"raw",text:"noise"});
  expect(driver.isTurnReady(turn.runId)).toBe(false);
  await stream.next();
  expect((await stream.next()).value).toEqual({kind:"turn_started"});
  expect(driver.isTurnReady(turn.runId)).toBe(true);
  await stream.return(undefined);
  expect(driver.isTurnReady(turn.runId)).toBe(false);
});
it("stops a local CLI that hangs before its first ready frame", async () => {
  const driver = new TestDriver('console.log("booting"); setInterval(()=>{},1000)');
  const stream = driver.runTurn(turn);
  expect((await stream.next()).value).toEqual({kind:"raw",text:"booting"});
  expect(driver.isTurnReady(turn.runId)).toBe(false);
  await driver.stopTurn(turn.runId);
  const events = [];
  for (let r = await stream.next(); !r.done; r = await stream.next()) events.push(r.value);
  expect(events.some(e => e.kind === "turn_started")).toBe(false);
  expect(driver.isTurnReady(turn.runId)).toBe(false);
});
it("honours a stop requested before the turn registered", async () => {
  const driver = new TestDriver('console.log(\'{"type":"turn.started"}\'); setInterval(()=>{},1000)');
  await driver.stopTurn("early");
  const events = [];
  for await (const e of driver.runTurn({...turn, runId:"early"})) events.push(e);
  expect(events).toEqual([]);
  expect((driver as unknown as { pendingStops: Set<string> }).pendingStops.size).toBe(0);
});
it("honours a stop that lands between mkdir and process registration", async () => {
  const driver = new TestDriver('console.log(\'{"type":"turn.started"}\'); setInterval(()=>{},1000)');
  const stream = driver.runTurn({...turn, runId:"gap"});
  const first = stream.next(); // runs until the mkdir await, before the active entry exists
  await driver.stopTurn("gap");
  const events = [];
  for (let r = await first; !r.done; r = await stream.next()) events.push(r.value);
  expect(events.some(e => e.kind === "turn_started")).toBe(false);
  expect((driver as unknown as { pendingStops: Set<string> }).pendingStops.size).toBe(0);
});
it("maps diagnostic permissions, exits and missing terminal frames", async () => {
  const collect = async (script: string) => {
    const events = [];
    for await (const e of new TestDriver(script).runTurn(turn)) events.push(e);
    return events;
  };
  expect(await collect('console.error("rejected: blocked by policy");console.log(\'{"type":"turn.completed"}\')'))
    .toContainEqual({kind:"permission_denied",text:expect.stringContaining("blocked by policy")});
  await expect(collect('console.error("failure");process.exitCode=2')).rejects.toThrow(/failure/);
  await expect(collect('console.log("not JSON")')).rejects.toThrow(/terminal/);
});

it.runIf(process.platform === "win32")("preserves the CLI failure when Windows tree cleanup fails", async () => {
  class FailingTreeDriver extends TestDriver {
    attempts = 0;
    protected override async killWindowsTree() {
      this.attempts++;
      throw new Error("taskkill.exe: \uFFFD\uFFFD");
    }
  }
  const driver = new FailingTreeDriver('console.log(JSON.stringify({type:"turn.failed",error:{message:"真实运行错误"}})); setInterval(()=>{},1000)');
  const stream = driver.runTurn(turn);
  await stream.next();
  await expect(stream.next()).rejects.toThrow(/^真实运行错误$/);
  expect(driver.attempts).toBe(1);
});

it("terminates a silent CLI even before its first complete frame",async () => {
  const driver = new TestDriver("setInterval(()=>{},1000)");
  driver.idleTimeoutMs = 200;
  await expect(driver.runTurn(turn).next()).rejects.toThrow(/无输出超时.*200/);
  expect(driver.isTurnReady(turn.runId)).toBe(false);
});

it("disables the no-output watchdog by default so long silent tool calls are not killed",async () => {
  const driver = new TestDriver('setTimeout(()=>{console.log(JSON.stringify({type:"turn.completed"}))},600)');
  expect(driver.idleTimeoutMs).toBe(0);
  for await (const _ of driver.runTurn(turn)) { /* drain */ }
});

it.each(["stdout","stderr"])("resets the idle timeout on partial bytes from %s",async pipe => {
  const script = 'let n=0;const timer=setInterval(()=>{process.'+pipe+'.write("x");if(++n===12){clearInterval(timer);console.log();console.log(JSON.stringify({type:"turn.completed"}))}},70)';
  const driver = new TestDriver(script);
  driver.idleTimeoutMs = 400;
  for await (const _ of driver.runTurn(turn)) { /* drain */ }
});

it("reaps the process tree before reporting idle timeout",async () => {
  const driver = new TestDriver('const child=require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",windowsHide:true}); console.log("child:"+child.pid); setInterval(()=>{},1000)');
  driver.idleTimeoutMs = 1000;
  const stream = driver.runTurn(turn);
  const first = await stream.next();
  if (first.done || first.value.kind !== "raw") throw new Error("Missing child PID");
  const pid = Number(first.value.text.split(":")[1]);
  try {
    await expect(stream.next()).rejects.toThrow(/无输出超时/);
    expect(() => process.kill(pid,0)).toThrow();
  } finally {
    await stream.return(undefined);
    try { process.kill(pid,"SIGKILL"); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
  }
});
