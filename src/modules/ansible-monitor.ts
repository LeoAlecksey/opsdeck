export type AnsibleEvent = { kind: string; play: string; task: string; host: string; detail: string; at: number };

export class AnsibleMonitor {
  events: AnsibleEvent[] = [];
  running = false;
  started = 0;
  last = 0;
  lastOutput = 0;
  private pending = "";
  private play = "";
  private task = "";
  private armed = false;
  private readonly ansi = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

  start(command: string, now = Date.now()) {
    if (!/(?:^|[\s;&|])(?:\S*\/)?ansible(?:-playbook)?(?:\s|$)/.test(command)) return false;
    this.events = [];
    this.pending = "";
    this.play = "";
    this.task = "";
    this.armed = true;
    this.running = true;
    this.started = this.last = this.lastOutput = now;
    return true;
  }

  feed(chunk: string, now = Date.now()) {
    if (!this.armed) return;
    this.lastOutput = now;
    this.pending += chunk.replace(this.ansi, "").replace(/\r/g, "\n");
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) this.line(line.trim(), now);
    if (this.pending.length > 8192) this.pending = this.pending.slice(-8192);
  }

  finish(code?: number, now = Date.now()) {
    if (!this.armed) return;
    this.line(this.pending.trim(), now);
    this.pending = "";
    this.running = false;
    this.armed = false;
    this.add(code ? "failed" : "done", "", code === undefined ? "Завершено" : `Код выхода ${code}`, now);
  }

  get idleMs() { return this.running ? Date.now() - this.last : 0; }
  get outputIdleMs() { return this.running ? Date.now() - this.lastOutput : 0; }
  get counts() {
    const out: Record<string, number> = {};
    for (const event of this.events) out[event.kind] = (out[event.kind] ?? 0) + 1;
    return out;
  }

  private add(kind: string, host: string, detail: string, at: number) {
    this.events.push({ kind, play: this.play, task: this.task, host, detail, at });
    if (this.events.length > 3000) this.events.shift();
    this.last = at;
  }

  private line(line: string, now: number) {
    let match = /^(PLAY|TASK|RUNNING HANDLER) \[(.+?)\] \*+$/.exec(line);
    if (match) {
      if (match[1] === "PLAY") this.play = match[2]; else this.task = match[2];
      this.add(match[1] === "PLAY" ? "play" : "task", "", match[2], now);
      return;
    }
    match = /^(ok|changed|skipping|fatal|failed|unreachable): \[([^\]]+)\](?: => (.*))?/i.exec(line);
    if (match) this.add(match[1].toLowerCase(), match[2], (match[3] ?? "").slice(0, 2000), now);
    else if (/^PLAY RECAP \*+$/.test(line)) this.add("recap", "", "Сводка", now);
    else if (/^\S+\s+: ok=\d+\s+changed=\d+/.test(line)) this.add("recap", line.split(/\s+:/)[0], line.slice(0, 2000), now);
  }
}
