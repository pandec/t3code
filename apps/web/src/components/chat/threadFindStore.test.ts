import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  attachThreadFindTimeline,
  closeThreadFind,
  openThreadFind,
  openThreadFindOnQuery,
  retainThreadFindForRoute,
  setThreadFindQuery,
  useThreadFindStore,
} from "./threadFindStore";
import { useThreadSplitStore } from "../thread-split/threadSplitStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const otherRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
const threadKey = "env-1:thread-1";

function setup() {
  closeThreadFind();
  useThreadSplitStore.setState({ secondaryRef: null, splitMounted: false });
  const navigate = vi.fn();
  const readPosition = vi.fn(() => ({ entryId: "entry-9", occurrence: 1 }));
  return { navigate, readPosition, timeline: { threadKey, navigate, readPosition } };
}

describe("thread find store", () => {
  it("restarts an open query from the viewport of the timeline showing the thread", () => {
    const { navigate, readPosition, timeline } = setup();
    const detach = attachThreadFindTimeline(timeline);
    openThreadFind(threadKey);
    // Opening find is manual navigation; reopening it is not.
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, focusRequestId: 1 });

    setThreadFindQuery(threadKey, " needle ");
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    // Opening again refocuses and restarts the search from where the viewport is.
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({
      query: " needle ",
      focusRequestId: 2,
      start: { entryId: "entry-9", occurrence: 1 },
      navigationId: 2,
      requestId: 2,
    });
    detach();
  });

  it("reads the viewport of the thread's own timeline while a side chat timeline is mounted", () => {
    const { navigate, readPosition, timeline } = setup();
    const sideChat = {
      threadKey: "env-1:side-chat",
      navigate: vi.fn(),
      readPosition: vi.fn(() => undefined),
    };
    const detachMain = attachThreadFindTimeline(timeline);
    const detachSideChat = attachThreadFindTimeline(sideChat);
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    setThreadFindQuery(threadKey, "needle");
    openThreadFind(threadKey);
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    expect(useThreadFindStore.getState().start).toEqual({ entryId: "entry-9", occurrence: 1 });
    expect(sideChat.readPosition).not.toHaveBeenCalled();
    detachSideChat();
    detachMain();
  });

  it("keeps find over Settings and Usage, and closes it on any other route", () => {
    setup();
    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    retainThreadFindForRoute({ modalPage: true, threadRef: null });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, query: "x" });

    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey: null, query: "" });

    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });
});

describe("thread find in a split", () => {
  it("reads the viewport of the pane showing the thread and survives the other pane's route", () => {
    const { navigate, readPosition, timeline } = setup();
    useThreadSplitStore.setState({ secondaryRef: threadRef, splitMounted: true });
    const detachSecondary = attachThreadFindTimeline(timeline);
    const otherNavigate = vi.fn();
    const otherReadPosition = vi.fn(() => undefined);
    const detachPrimary = attachThreadFindTimeline({
      threadKey: "env-1:thread-2",
      navigate: otherNavigate,
      readPosition: otherReadPosition,
    });
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(otherNavigate).not.toHaveBeenCalled();
    setThreadFindQuery(threadKey, "needle");
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    expect(otherReadPosition).not.toHaveBeenCalled();

    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState().threadKey).toBe(threadKey);

    useThreadSplitStore.setState({ splitMounted: false });
    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
    detachPrimary();
    detachSecondary();
  });
});
