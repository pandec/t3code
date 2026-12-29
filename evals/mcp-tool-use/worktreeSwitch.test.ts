import { assert, it } from "@effect/vitest";

import { makeWorktreeSwitch } from "./worktreeSwitch.ts";

const target = "/home/user/.t3/worktrees/app/feat-search";
const isCheckout = (path: string) => path === target;

it("answers the switch tools as T3 does, refusals included", () => {
  const codex = makeWorktreeSwitch({ driver: "codex", worktreePath: null, branch: "main" });
  assert.deepEqual(JSON.parse(codex.call("worktree_switch_status", undefined, isCheckout).text), {
    request: null,
  });
  for (const path of ["feat-search", "/home/user/other"]) {
    assert.isTrue(codex.call("switch_worktree", path, isCheckout).isError);
  }
  const pending = codex.call("switch_worktree", target, isCheckout);
  assert.isFalse(pending.isError);
  assert.include(pending.text, '"status":"pending"');
  assert.include(
    codex.call("cancel_worktree_switch", undefined, isCheckout).text,
    '"status":"cancelled"',
  );

  const claude = makeWorktreeSwitch({ driver: "claudeAgent", worktreePath: null, branch: "main" });
  const refused = claude.call("switch_worktree", target, isCheckout);
  assert.isTrue(refused.isError);
  assert.include(refused.text, "EnterWorktree");
});
