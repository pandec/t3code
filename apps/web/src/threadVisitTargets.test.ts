import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { threadVisitHistory } from "./threadLastVisited";
import {
  readOffShellVisits,
  resolveVisitTarget,
  resolveVisitTargetAfterPark,
} from "./threadVisitTargets";

const shells = vi.hoisted(
  () =>
    new Map<
      string,
      {
        archivedAt: string | null;
        snoozedUntil: string | null;
        lineage: { relationshipToParent: "fork" | "subagent" | null; sideChat?: boolean };
      }
    >(),
);
vi.mock("./state/entities", () => ({
  readThreadShell: (ref: { environmentId: string; threadId: string }) => {
    const shell = shells.get(ref.threadId);
    return shell ? { ...shell, id: ref.threadId, environmentId: ref.environmentId } : null;
  },
}));
const shellState = vi.hoisted(() => ({
  generation: 1,
  olderSettledCut: true,
  removed: new Set<string>(),
  hidden: new Set<string>(),
  hiding: false,
}));
vi.mock("./rpc/atomRegistry", () => ({
  appAtomRegistry: { get: (atom: { read: () => unknown }) => atom.read() },
}));
vi.mock("./connection/catalog", () => ({
  environmentCatalog: {
    catalogValueAtom: { read: () => ({ entries: { get: () => ({ enabled: true }) } }) },
  },
}));
vi.mock("./state/shell", () => ({
  environmentShell: {
    stateAtom: () => ({
      read: () =>
        AsyncResult.success({
          snapshot: Option.some(
            shellState.olderSettledCut ? { olderSettled: { before: "2026-01-01" } } : {},
          ),
          generation: shellState.generation,
          removedAt: new Map([...shellState.removed].map((id) => [id, 1])),
        }),
    }),
  },
}));
vi.mock("./state/threads", () => ({
  environmentThreadShells: {
    hiddenThreadKeysAtom: { read: () => shellState.hidden },
    anyEnvironmentHidingAtom: { read: () => shellState.hiding },
  },
}));
vi.mock("./composerDraftStore", () => ({
  useComposerDraftStore: {
    getState: () => ({ getDraftSession: () => null, getPromotedDraftRedirect: () => null }),
  },
}));

const environmentId = EnvironmentId.make("env");
const ref = (id: string) => scopeThreadRef(environmentId, ThreadId.make(id));
const listed = { relationshipToParent: null };
const visit = (id: string) => threadVisitHistory.record({ kind: "server", threadRef: ref(id) });

beforeEach(() => {
  shells.clear();
  shellState.generation = 1;
  shellState.olderSettledCut = true;
  shellState.removed.clear();
  shellState.hidden.clear();
  shellState.hiding = false;
  for (const id of ["previous", "snoozed"]) {
    shells.set(id, { archivedAt: null, snoozedUntil: null, lineage: listed });
  }
  visit("previous");
  visit("snoozed");
});

describe("resolveVisitTargetAfterPark", () => {
  it("returns the thread visited before the snoozed one", () => {
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toEqual({
      kind: "server",
      threadRef: ref("previous"),
    });
  });

  it("skips a previous thread that is snoozed or snoozing in the same batch", () => {
    shells.set("previous", {
      archivedAt: null,
      snoozedUntil: "2999-01-01T00:00:00.000Z",
      lineage: listed,
    });
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
    shells.set("previous", { archivedAt: null, snoozedUntil: null, lineage: listed });
    expect(
      resolveVisitTargetAfterPark(ref("snoozed"), new Set([scopedThreadKey(ref("previous"))])),
    ).toBeNull();
  });

  it("skips a previous hidden thread or side chat", () => {
    shellState.hidden.add(threadKey(ref("previous")));
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
    shellState.hidden.clear();
    shells.set("previous", {
      archivedAt: null,
      snoozedUntil: null,
      lineage: { relationshipToParent: "fork", sideChat: true },
    });
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
  });
});

describe("older settled threads without a loaded shell", () => {
  // The thread is seen with a shell while open, then a cold-connect snapshot leaves it out.
  const leave = (id: string) => {
    expect(resolveVisitTarget({ kind: "server", threadRef: ref(id) })).not.toBeNull();
    shells.delete(id);
  };

  it("stay openable after leaving them", () => {
    leave("previous");
    expect(readOffShellVisits().has(scopedThreadKey(ref("previous")))).toBe(true);
    expect(resolveVisitTarget({ kind: "server", threadRef: ref("previous") })).toEqual({
      kind: "server",
      threadRef: ref("previous"),
    });
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toEqual({
      kind: "server",
      threadRef: ref("previous"),
    });
  });

  it("are rejected once removed, after a new snapshot, or when the shell keeps every settled thread", () => {
    leave("previous");
    shellState.hiding = true;
    expect(readOffShellVisits().size).toBe(0);
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
    shellState.hiding = false;
    shellState.removed.add("previous");
    expect(readOffShellVisits().size).toBe(0);
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
    shellState.removed.clear();
    // A reconnect's snapshot cleared any removal streamed while offline.
    shellState.generation = 2;
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
    shellState.generation = 1;
    shellState.olderSettledCut = false;
    expect(resolveVisitTargetAfterPark(ref("snoozed"))).toBeNull();
  });
});
