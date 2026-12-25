import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { ThreadPaneContext } from "../thread-split/threadPaneContext";
import { useThreadSplitStore } from "../thread-split/threadSplitStore";
import { ThreadHandoffFollower, useThreadHandoffBannerItem } from "./ThreadHandoffBanner";

const state = vi.hoisted(() => ({
  navigate: vi.fn(async () => undefined),
  redirect: vi.fn(),
  connected: [] as string[],
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Navigate: ((props: unknown) => {
    state.redirect(props);
    return null;
  }) as never,
  useNavigate: (() => state.navigate) as never,
  useParams: (() => ({ environmentId: "here", threadId: "primary" })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: (() => state.connected) as never,
}));

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const source = scopeThreadRef(here, ThreadId.make("source"));
const destination = scopeThreadRef(there, ThreadId.make("moved"));
const shell = {
  environmentId: here,
  id: source.threadId,
  handoff: {
    state: "departed" as const,
    handoffId: "handoff-1",
    environmentId: there,
    label: "Laptop",
    threadId: destination.threadId,
  },
};

describe("ThreadHandoffFollower", () => {
  it("follows a move from the secondary pane in that pane, leaving the primary route", async () => {
    const initialSplit = useThreadSplitStore.getState();
    useThreadSplitStore.setState({
      splitMounted: true,
      secondaryRef: source,
      activePaneId: "primary",
    });
    state.connected = [here, there];
    try {
      await using _screen = await render(
        <ThreadPaneContext value="secondary">
          <ThreadHandoffFollower shell={shell} />
        </ThreadPaneContext>,
      );
      await act(async () => {});
      const split = useThreadSplitStore.getState();
      expect(split.secondaryRef).toEqual(destination);
      expect(split.activePaneId).toBe("primary");
      expect(state.navigate).not.toHaveBeenCalled();
      expect(state.redirect).not.toHaveBeenCalled();
    } finally {
      useThreadSplitStore.setState(initialSplit, true);
    }
  });
});

describe("useThreadHandoffBannerItem", () => {
  it("opens a move to an unconnected machine over the link and connects to it", async () => {
    state.connected = [here];
    state.navigate.mockClear();
    function Banner() {
      return <>{useThreadHandoffBannerItem(shell)?.actions}</>;
    }
    await using screen = await render(<Banner />);
    await screen.getByRole("button", { name: "Open on Laptop" }).click();
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        search: { connect: true },
      }),
    );
  });
});
