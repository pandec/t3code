import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createThreadVisitHistory } from "./threadLastVisited";
import { DraftId } from "./composerDraftStore";
import type { ThreadRouteTarget } from "./threadRoutes";

const threadRef = (environmentId: string, threadId: string): ScopedThreadRef => ({
  environmentId: EnvironmentId.make(environmentId),
  threadId: ThreadId.make(threadId),
});

const server = (ref: ScopedThreadRef): ThreadRouteTarget => ({ kind: "server", threadRef: ref });
const draft = (id: string): ThreadRouteTarget => ({ kind: "draft", draftId: DraftId.make(id) });

const A = server(threadRef("env-a", "thread-a"));
const B = server(threadRef("env-a", "thread-b"));
const C = server(threadRef("env-b", "thread-a"));
const D = draft("draft-1");

describe("createThreadVisitHistory", () => {
  it("keeps all visits in order and toggles between the last two", () => {
    const history = createThreadVisitHistory();
    expect(history.resolveTarget(null)).toBeNull();
    history.record(A);
    expect(history.resolveTarget(A)).toBeNull();
    history.record(B);
    expect(history.resolveTarget(B)).toEqual(A);
    history.record(A);
    expect(history.resolveTarget(A)).toEqual(B);
    history.record(C);
    expect(history.resolveTarget(C)).toEqual(A);
    expect(history.read()).toEqual([C, A, B]);
    // Repeated visits of the focused entry never shift the pair.
    history.record(server({ ...threadRef("env-b", "thread-a") }));
    expect(history.resolveTarget(C)).toEqual(A);
  });

  it("toggles between a thread and a draft", () => {
    const history = createThreadVisitHistory();
    history.record(A);
    history.record(D);
    expect(history.resolveTarget(D)).toEqual(A);
    history.record(A);
    expect(history.resolveTarget(A)).toEqual(D);
  });

  it("follows a sent draft to its thread without losing the older entry", () => {
    const history = createThreadVisitHistory();
    let promoted = false;
    const resolve = (target: ThreadRouteTarget) =>
      target.kind === "draft" && promoted ? B : target;
    history.record(A, resolve);
    history.record(D, resolve);
    promoted = true;
    // Store notifications arrive while the route still points to the draft.
    history.record(draft("draft-1"), resolve);
    history.record(B, resolve);
    expect(history.resolveTarget(B, resolve)).toEqual(A);
    expect(history.read()).toEqual([B, A]);
    history.record(A, resolve);
    expect(history.resolveTarget(A, resolve)).toEqual(B);
  });

  it("skips entries that can no longer open", () => {
    const history = createThreadVisitHistory();
    history.record(A);
    history.record(D);
    // The draft was discarded.
    const withoutDraft = (target: ThreadRouteTarget) => (target === D ? null : target);
    expect(history.resolveTarget(null, withoutDraft)).toEqual(A);
    expect(history.resolveTarget(A, withoutDraft)).toBeNull();
    expect(history.resolveTarget(null, () => null)).toBeNull();
  });
});
