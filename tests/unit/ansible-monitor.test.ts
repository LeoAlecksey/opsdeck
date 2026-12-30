import { expect, test } from "vitest";
import { AnsibleMonitor } from "../../src/modules/ansible-monitor";

test("Ansible monitor tracks tasks, failures and recap", () => {
  const monitor = new AnsibleMonitor();
  expect(monitor.start("ansible-playbook site.yml -e env=dev", 1000)).toBe(true);
  monitor.feed("PLAY [web] *****\nTASK [deploy] *****\nchanged: [host1]\n", 1100);
  monitor.feed("fatal: [host2]: FAILED! => {\"msg\":\"denied\"}\nPLAY RECAP *****\nhost1 : ok=1 changed=1 unreachable=0 failed=0\n", 1200);
  monitor.finish(2, 1300);
  expect(monitor.running).toBe(false);
  expect(monitor.events.map(e => e.kind)).toEqual(["play", "task", "changed", "fatal", "recap", "recap", "failed"]);
  expect(monitor.lastOutput).toBe(1200);
});
