import { readActivePaneThreadTarget } from "../components/thread-split/threadOpenTarget";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftLabIntent,
  type DraftThreadEnvMode,
  type DraftThreadState,
  useComposerDraftStore,
} from "../composerDraftStore";
import { shouldDefaultToLabMode } from "../components/labs/labs.logic";
import { loadLabsInventory } from "../state/labs";
import { hasPendingKeys } from "../components/chat/pendingKeys";
import { countPreparingComposerImages } from "../components/chat/preparingComposerImages";
import { newDraftId, newThreadId } from "../lib/utils";
import {
  orderItemsByPreferredIds,
  resolveSidebarProjectScopePhysicalKeys,
} from "../components/Sidebar.logic";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import {
  deriveLogicalProjectKeyFromSettings,
  getProjectOrderKey,
  resolveGroupDefaultProject,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  readProjects,
  readThreadShell,
  readThreadShells,
  useProjects,
  useQuietThreadShell,
} from "../state/entities";
import {
  draftModelSelectionApplies,
  hasExplicitComposerModelSelection,
  PROJECT_DEFAULT_THREAD_GROUP,
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
  threadHasStarted,
} from "../lib/chatThreadActions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { trackPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { readProjectDefaultThreadGroupId } from "../lib/projectDefaultThreadGroup";
import { peekT3ProjectFile, readT3ProjectFile } from "../lib/t3ProjectFileDefaults";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { getClientSettings, useClientSettings } from "./useSettings";
import { getLocalStorageItem, useLocalStorage } from "./useLocalStorage";
import * as Schema from "effect/Schema";
import { useAtomValue } from "@effect/atom-react";
import { defaultProjectFallbackReadyAtom } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { useThreadRouteTarget } from "./useThreadRouteTarget";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

export const LAST_USED_PROJECT_STORAGE_KEY = "t3code:last-used-project:v1";
export const lastUsedProjectKeySchema = Schema.NullOr(Schema.String);

export function readLastUsedProjectKey(): string | null {
  try {
    return getLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY, lastUsedProjectKeySchema);
  } catch {
    return null;
  }
}

/**
 * Precedence, lowest to highest: per-provider sticky memory; the project's
 * `defaultModelSelection` (options merge, so sticky effort/context still apply); the
 * viewed thread's carried selection, only within the same logical project. A draft in
 * another project never inherits the previous project's model.
 */
export function seedNewDraftModelState(input: {
  draftId: DraftId;
  logicalProjectKey: string;
  projectDefaultModelSelection: ModelSelection | null;
  carryModelSelection: ModelSelection | null;
  carrySourceLogicalProjectKey: string | null;
}): void {
  const { applyStickyState, setModelSelection } = useComposerDraftStore.getState();
  applyStickyState(input.draftId);
  if (input.projectDefaultModelSelection) {
    setModelSelection(input.draftId, input.projectDefaultModelSelection);
  }
  const carryIsSameLogicalProject = input.carrySourceLogicalProjectKey === input.logicalProjectKey;
  if (input.carryModelSelection && carryIsSameLogicalProject) {
    // After sticky state and the project default so the viewed thread's exact
    // selection (model + options like effort and context window) wins.
    // replaceOptions: the carried selection is a complete snapshot — absent
    // options mean "no options", not "keep whatever was just seeded".
    setModelSelection(input.draftId, input.carryModelSelection, { replaceOptions: true });
  }
}

/**
 * Same carry rule as seedNewDraftModelState, for a reused empty draft: the carry
 * applies only within its own logical project. A reused draft is already seeded, so
 * nothing is written when the carry does not apply.
 */
export function applyCarryModelSelectionToReusedDraft(input: {
  draftId: DraftId;
  logicalProjectKey: string;
  carryModelSelection: ModelSelection | null;
  carrySourceLogicalProjectKey: string | null;
}): void {
  if (!input.carryModelSelection) return;
  if (input.carrySourceLogicalProjectKey !== input.logicalProjectKey) return;
  // The carried selection is a complete snapshot of the viewed thread's
  // model state: absent options mean "no options", not "keep the stale
  // draft's options".
  useComposerDraftStore.getState().setModelSelection(input.draftId, input.carryModelSelection, {
    replaceOptions: true,
  });
}

/**
 * The carry may out-rank the target project's default only within the same logical
 * project. Draft sources record their logical project key; server threads resolve it
 * through the project list, falling back to the scoped key when the project is unloaded.
 */
export function resolveCarrySourceLogicalProjectKey(input: {
  carrySourceDraftLogicalProjectKey: string | null;
  carrySourceShellProjectRef: ScopedProjectRef | null;
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity">
  >;
  projectGroupingSettings: ProjectGroupingSettings;
}): string | null {
  if (input.carrySourceDraftLogicalProjectKey !== null) {
    return input.carrySourceDraftLogicalProjectKey;
  }
  const carrySourceProjectRef = input.carrySourceShellProjectRef;
  if (!carrySourceProjectRef) {
    return null;
  }
  const carrySourceProject = input.projects.find(
    (candidate) =>
      candidate.id === carrySourceProjectRef.projectId &&
      candidate.environmentId === carrySourceProjectRef.environmentId,
  );
  return carrySourceProject
    ? deriveLogicalProjectKeyFromSettings(carrySourceProject, input.projectGroupingSettings)
    : scopedProjectKey(carrySourceProjectRef);
}

interface NewThreadWorkspaceOptions {
  branch?: string | null;
  worktreePath?: string | null;
  envMode?: DraftThreadEnvMode;
  startFromOrigin?: boolean;
  /** Fork (SP Labs): the lab a Lab-mode draft targets. */
  lab?: DraftLabIntent | null;
  workspaceExplicit?: boolean;
}

function pickExplicitWorkspaceOptions(options: NewThreadWorkspaceOptions | undefined) {
  return {
    ...(options?.branch !== undefined ? { branch: options.branch } : {}),
    ...(options?.worktreePath !== undefined ? { worktreePath: options.worktreePath } : {}),
    ...(options?.envMode !== undefined ? { envMode: options.envMode } : {}),
    ...(options?.startFromOrigin !== undefined ? { startFromOrigin: options.startFromOrigin } : {}),
    ...(options?.lab !== undefined ? { lab: options.lab } : {}),
    ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
      ? { workspaceExplicit: true }
      : {}),
  };
}

export function useNewThreadHandler() {
  return createNewThreadHandler(useRouter());
}

export type NewThreadHandler = ReturnType<typeof createNewThreadHandler>;

export function createNewThreadHandler(router: AnyRouter) {
  const getCurrentRouteTarget = () => {
    const currentRouteParams = router.state.matches[router.state.matches.length - 1]?.params ?? {};
    return readActivePaneThreadTarget(resolveThreadRouteTarget(currentRouteParams));
  };

  return (
    projectRef: ScopedProjectRef,
    options?: {
      branch?: string | null;
      worktreePath?: string | null;
      envMode?: DraftThreadEnvMode;
      startFromOrigin?: boolean;
      lab?: DraftLabIntent | null;
      /** Custom group the new thread joins on first send; null is Active.
       * Absent keeps whatever a reused draft already holds; a new draft takes the project's default. */
      customGroupId?: string | null | typeof PROJECT_DEFAULT_THREAD_GROUP;
      replace?: boolean;
      /** Composer text for the draft, set before it shows. A draft with user text keeps it. */
      prompt?: string;
      /**
       * Opens the project's draft for this thread group, which joins the group when sent. It is
       * never the project's ordinary draft, and an ordinary call never opens or changes it.
       */
      group?: ThreadGroup;
    },
  ): Promise<{ draftId: DraftId; threadId: ThreadId } | null> => {
    const projects = readProjects();
    const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
    // Read at call time; status pushes replace the config map and would recreate every sidebar handler.
    const environmentServerConfigs = appAtomRegistry.get(environmentServerConfigsAtom);
    const targetServerSettings =
      environmentServerConfigs.get(projectRef.environmentId)?.settings ?? DEFAULT_SERVER_SETTINGS;
    const {
      getComposerDraft,
      getDraftSessionByLogicalProjectKey,
      getDraftSession,
      getDraftThread,
      setDraftThreadContext,
      setLogicalProjectDraftThreadId,
      setPrompt,
    } = useComposerDraftStore.getState();
    const hasContent = (id: DraftId) =>
      hasPendingKeys(id) ||
      countPreparingComposerImages(id) > 0 ||
      composerDraftHasUserContent(getComposerDraft(id));
    // Never over text the user wrote: a draft can gain some while this awaits.
    const seedPrompt = (draftId: DraftId) => {
      if (options?.prompt === undefined) return;
      if (hasContent(draftId)) return;
      setPrompt(draftId, options.prompt);
    };
    const currentRouteTarget = getCurrentRouteTarget();
    // A new thread carries the viewed thread's model (over the project default only in the
    // same logical project) and interaction mode. Permissions, branch, worktree, and env
    // mode come from configured defaults unless explicitly passed.
    const carrySourceShell =
      currentRouteTarget?.kind === "server" ? readThreadShell(currentRouteTarget.threadRef) : null;
    const carrySourceDraft =
      currentRouteTarget?.kind === "draft" ? getDraftSession(currentRouteTarget.draftId) : null;
    const carrySourceComposer = currentRouteTarget
      ? getComposerDraft(
          currentRouteTarget.kind === "server"
            ? currentRouteTarget.threadRef
            : currentRouteTarget.draftId,
        )
      : null;
    const composerActiveProvider = draftModelSelectionApplies(
      carrySourceComposer,
      threadHasStarted(carrySourceShell),
    )
      ? (carrySourceComposer?.activeProvider ?? null)
      : null;
    const composerModelSelection = composerActiveProvider
      ? (carrySourceComposer?.modelSelectionByProvider[composerActiveProvider] ?? null)
      : null;
    const carryModelSelection = composerModelSelection ?? carrySourceShell?.modelSelection ?? null;
    const carryInteractionMode =
      carrySourceComposer?.interactionMode ??
      carrySourceShell?.interactionMode ??
      carrySourceDraft?.interactionMode ??
      null;
    const project = projects.find(
      (candidate) =>
        candidate.id === projectRef.projectId &&
        candidate.environmentId === projectRef.environmentId,
    );
    const projectSettings = resolveProjectSettings(
      targetServerSettings,
      project?.id ?? null,
      project,
    );
    const configuredDefaultModelSelection = projectSettings.settings.defaultModelSelection ?? null;
    const fallbackResolution = resolveNewThreadModelSelection({
      defaultSelection:
        configuredDefaultModelSelection ??
        (carryModelSelection || useComposerDraftStore.getState().stickyActiveProvider !== null
          ? null
          : resolveProjectDefaultProviderModelSelection(
              environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
              targetServerSettings,
              projectRef.projectId,
            )),
      fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
      providers: environmentServerConfigs.get(projectRef.environmentId)?.providers ?? [],
      settings: targetServerSettings,
      projectId: projectRef.projectId,
      now: Date.now(),
    });
    const projectDefaultModelSelection = fallbackResolution.fallback
      ? fallbackResolution.selection
      : configuredDefaultModelSelection;
    const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
    const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
      resolveNewThreadEnvMode({
        projectSettings: resolveProjectSettings(
          targetServerSettings,
          project?.id ?? null,
          project,
          projectFile,
        ),
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: environmentServerConfigs.get(projectRef.environmentId)?.newProjectsRoot,
        projectHasThreads:
          readThreadShells().some(
            (thread) =>
              thread.environmentId === projectRef.environmentId &&
              thread.projectId === projectRef.projectId,
          ) ||
          readUnloadedThreadCount(
            [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
            [],
          ) > 0,
      });
    const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
      resolveNewDraftStartFromOrigin({
        envMode,
        newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
      });
    // The draft opens without waiting on t3.json: a cold read takes seconds on a loaded host.
    // Its workspace default lands afterwards unless the user picked a workspace or sent first.
    const resolveDefaultEnvMode = () => {
      // Fork (SP Labs): "Default to Lab mode" wins, but only in the labs project and only while
      // SP Labs resolves; the inventory carries both, so it lands like a late t3.json default.
      const labDefaultRead =
        targetServerSettings.labs.defaultToLabMode &&
        targetServerSettings.labs.spLabsDirectory !== "" &&
        project !== undefined
          ? loadLabsInventory(projectRef.environmentId).then((inventory) =>
              shouldDefaultToLabMode({
                defaultToLabMode: true,
                configured: inventory?.configured === true,
                labsProjectId: inventory?.projectId ?? null,
                projectId: project.id,
              }),
            )
          : null;
      // Environment queries wait for a connection, so an offline machine's file is never read.
      const consultProjectFile =
        project !== undefined &&
        projectSettings.settings.defaultThreadEnvMode === null &&
        appAtomRegistry
          .get(environmentSummaries.connectedEnvironmentIdsAtom)
          .includes(project.environmentId);
      const projectFileRead = consultProjectFile
        ? readT3ProjectFile(project.environmentId, project.workspaceRoot)
        : null;
      const cachedProjectFile = consultProjectFile
        ? peekT3ProjectFile(project.environmentId, project.workspaceRoot)
        : null;
      const envMode = envModeFor(cachedProjectFile ?? null);
      const pendingProjectFile = cachedProjectFile === undefined ? projectFileRead : null;
      if (labDefaultRead === null && pendingProjectFile === null) {
        return { envMode, applyProjectFile: () => {} };
      }
      const resolvedEnvMode = Promise.all([labDefaultRead, pendingProjectFile]).then(
        ([labDefault, projectFile]): DraftThreadEnvMode =>
          labDefault === true
            ? "lab"
            : pendingProjectFile === null
              ? envMode
              : envModeFor(projectFile ?? null),
      );
      const applyProjectFile = (draftId: DraftId) => {
        trackPendingWorkspaceDefault(
          draftId,
          projectRef,
          { envMode, startFromOrigin: startFromOriginFor(envMode) },
          resolvedEnvMode.then((fileEnvMode) => ({
            envMode: fileEnvMode,
            startFromOrigin: startFromOriginFor(fileEnvMode),
          })),
        );
      };
      return { envMode, applyProjectFile };
    };
    const logicalProjectKey = project
      ? deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings)
      : scopedProjectKey(projectRef);
    const carrySourceLogicalProjectKey = resolveCarrySourceLogicalProjectKey({
      carrySourceDraftLogicalProjectKey: carrySourceDraft?.logicalProjectKey ?? null,
      carrySourceShellProjectRef: carrySourceShell
        ? scopeProjectRef(carrySourceShell.environmentId, carrySourceShell.projectId)
        : null,
      projects,
      projectGroupingSettings,
    });
    const hasBranchOption = options?.branch !== undefined;
    const hasWorktreePathOption = options?.worktreePath !== undefined;
    const hasEnvModeOption = options?.envMode !== undefined;
    const hasStartFromOriginOption = options?.startFromOrigin !== undefined;
    const hasLabOption = options?.lab !== undefined;
    // A group pick belongs to the unsent draft, like its branch and env mode: returning
    // to that draft keeps it, and only an explicit option or the picker changes it. A
    // promoted draft is left behind, so the next draft starts in the project's default.
    const projectDefaultGroupId = readProjectDefaultThreadGroupId(projectRef);
    const requestedGroupId =
      options?.customGroupId === PROJECT_DEFAULT_THREAD_GROUP
        ? projectDefaultGroupId
        : options?.customGroupId;
    const customGroupFields =
      requestedGroupId === undefined ? {} : { customGroupId: requestedGroupId };
    const group = options?.group;
    const storedDraftThread = getDraftSessionByLogicalProjectKey(logicalProjectKey, group?.id);
    const storedDraftThreadRef = storedDraftThread
      ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
      : null;
    const reusableStoredDraftThread =
      storedDraftThread !== null &&
      storedDraftThread.promotedTo == null &&
      storedDraftThreadRef !== null &&
      readThreadShell(storedDraftThreadRef) === null
        ? storedDraftThread
        : null;
    if (storedDraftThreadRef && reusableStoredDraftThread === null) {
      markPromotedDraftThreadByRef(storedDraftThreadRef);
    }
    const emptyStoredDraftThread =
      reusableStoredDraftThread && !hasContent(reusableStoredDraftThread.draftId)
        ? reusableStoredDraftThread
        : null;
    const latestActiveDraftThread: DraftThreadState | null = currentRouteTarget
      ? currentRouteTarget.kind === "server"
        ? getDraftThread(currentRouteTarget.threadRef)
        : getDraftSession(currentRouteTarget.draftId)
      : null;
    if (emptyStoredDraftThread) {
      return (async () => {
        const isDraftAlreadyOpen =
          currentRouteTarget?.kind === "draft" &&
          currentRouteTarget.draftId === emptyStoredDraftThread.draftId;
        const hasExplicitWorkspaceOption =
          hasBranchOption ||
          hasWorktreePathOption ||
          hasEnvModeOption ||
          hasStartFromOriginOption ||
          hasLabOption;
        let workspaceContext: NewThreadWorkspaceOptions | null = null;
        let applyProjectFile: ((draftId: DraftId) => void) | null = null;
        if (hasExplicitWorkspaceOption) {
          workspaceContext = pickExplicitWorkspaceOptions(options);
        } else if (!isDraftAlreadyOpen) {
          const defaultEnvMode = resolveDefaultEnvMode();
          applyProjectFile = defaultEnvMode.applyProjectFile;
          workspaceContext = {
            branch: null,
            worktreePath: null,
            envMode: defaultEnvMode.envMode,
            startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
            workspaceExplicit: false,
          };
        }
        if (workspaceContext) {
          setDraftThreadContext(emptyStoredDraftThread.draftId, {
            ...workspaceContext,
            ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
          });
        }
        const reopenedDraftId = emptyStoredDraftThread.draftId;
        if (!isDraftAlreadyOpen) {
          // Upstream: a reopened empty draft resets to the project model, so the same-project
          // carry that new drafts prefer applies only when the project names no default.
          const { applyStickyState, setModelSelection } = useComposerDraftStore.getState();
          applyStickyState(reopenedDraftId);
          const modelSelectionOverride = resolveNewThreadModelSelectionOverride({
            projectDefaultSelection: projectDefaultModelSelection ?? null,
            carrySelection: carryModelSelection,
            carrySourceDraftId:
              currentRouteTarget?.kind === "draft" ? currentRouteTarget.draftId : null,
            destinationDraftId: reopenedDraftId,
          });
          if (modelSelectionOverride) {
            setModelSelection(reopenedDraftId, modelSelectionOverride, { replaceOptions: true });
          }
        } else if (!hasExplicitComposerModelSelection(getComposerDraft(reopenedDraftId))) {
          // An open draft keeps an explicit pick; otherwise it re-resolves like a new draft
          // (sticky, project default, then a same-project carry) so a changed pin reaches it.
          seedNewDraftModelState({
            draftId: reopenedDraftId,
            logicalProjectKey,
            projectDefaultModelSelection,
            carryModelSelection,
            carrySourceLogicalProjectKey,
          });
        }
        // Remapping physical projects clears workspace context; preserve the branch and worktree.
        setLogicalProjectDraftThreadId(
          logicalProjectKey,
          projectRef,
          emptyStoredDraftThread.draftId,
          {
            threadId: emptyStoredDraftThread.threadId,
            ...workspaceContext,
            ...(!isDraftAlreadyOpen ? { runtimeMode: defaultRuntimeMode } : {}),
            ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
            ...customGroupFields,
            // Also takes the group's current name.
            ...(group ? { group } : {}),
          },
        );
        const opened = {
          draftId: emptyStoredDraftThread.draftId,
          threadId: emptyStoredDraftThread.threadId,
        };
        seedPrompt(emptyStoredDraftThread.draftId);
        applyProjectFile?.(emptyStoredDraftThread.draftId);
        const routeTargetAfterWrites = getCurrentRouteTarget();
        if (
          routeTargetAfterWrites?.kind === "draft" &&
          routeTargetAfterWrites.draftId === emptyStoredDraftThread.draftId
        ) {
          return opened;
        }
        await router.navigate({
          to: "/draft/$draftId",
          params: { draftId: emptyStoredDraftThread.draftId },
          replace: options?.replace ?? false,
        });
        return opened;
      })();
    }

    if (
      latestActiveDraftThread &&
      currentRouteTarget?.kind === "draft" &&
      latestActiveDraftThread.logicalProjectKey === logicalProjectKey &&
      // An open group draft stays that group's draft; an ordinary draft does not become one.
      latestActiveDraftThread.group?.id === group?.id &&
      latestActiveDraftThread.promotedTo == null &&
      !hasContent(currentRouteTarget.draftId)
    ) {
      if (
        hasBranchOption ||
        hasWorktreePathOption ||
        hasEnvModeOption ||
        hasStartFromOriginOption ||
        hasLabOption
      ) {
        setDraftThreadContext(currentRouteTarget.draftId, pickExplicitWorkspaceOptions(options));
      }
      setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, currentRouteTarget.draftId, {
        threadId: latestActiveDraftThread.threadId,
        createdAt: latestActiveDraftThread.createdAt,
        runtimeMode: latestActiveDraftThread.runtimeMode,
        interactionMode: latestActiveDraftThread.interactionMode,
        ...pickExplicitWorkspaceOptions(options),
        ...customGroupFields,
      });
      seedPrompt(currentRouteTarget.draftId);
      return Promise.resolve({
        draftId: currentRouteTarget.draftId,
        threadId: latestActiveDraftThread.threadId,
      });
    }

    const draftId = newDraftId();
    const threadId = newThreadId();
    const createdAt = new Date().toISOString();
    return (async () => {
      const defaultEnvMode = options?.envMode === undefined ? resolveDefaultEnvMode() : null;
      const initialEnvMode = options?.envMode ?? defaultEnvMode?.envMode ?? "local";
      setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId, {
        threadId,
        createdAt,
        branch: options?.branch ?? null,
        worktreePath: options?.worktreePath ?? null,
        envMode: initialEnvMode,
        startFromOrigin: options?.startFromOrigin ?? startFromOriginFor(initialEnvMode),
        ...(options?.lab !== undefined ? { lab: options.lab } : {}),
        ...(options?.envMode !== undefined || options?.startFromOrigin !== undefined
          ? { workspaceExplicit: true }
          : {}),
        runtimeMode: defaultRuntimeMode,
        ...(carryInteractionMode ? { interactionMode: carryInteractionMode } : {}),
        customGroupId: requestedGroupId === undefined ? projectDefaultGroupId : requestedGroupId,
        ...(group ? { group } : {}),
      });
      seedNewDraftModelState({
        draftId,
        logicalProjectKey,
        projectDefaultModelSelection,
        carryModelSelection,
        carrySourceLogicalProjectKey,
      });
      seedPrompt(draftId);
      defaultEnvMode?.applyProjectFile(draftId);
      await router.navigate({
        to: "/draft/$draftId",
        params: { draftId },
        replace: options?.replace ?? false,
      });
      return { draftId, threadId };
    })();
  };
}

interface SidebarProjectFilterInput {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly projectGroupingSettings: ProjectGroupingSettings;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly scopeKeys: readonly string[] | null;
  readonly hiddenProjectKeys: readonly string[];
  readonly environmentScopeIds: readonly string[] | null;
}

/** Fork: whether a project passes the sidebar's project allowlist, hidden projects, and environment filter. */
export function createSidebarProjectFilter(
  input: SidebarProjectFilterInput,
): (projectRef: ScopedProjectRef) => boolean {
  // Filters store logical project keys; resolve them once, on first use, through the sidebar's grouping.
  const resolvePhysicalKeys = () => {
    const groups = buildSidebarProjectSnapshots({
      projects: input.projects,
      groupScratchProjects: true,
      settings: input.projectGroupingSettings,
      primaryEnvironmentId: input.primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    return {
      scoped: resolveSidebarProjectScopePhysicalKeys(
        groups,
        input.scopeKeys === null ? null : new Set(input.scopeKeys),
      ),
      hidden: resolveSidebarProjectScopePhysicalKeys(groups, new Set(input.hiddenProjectKeys)),
    };
  };
  let physicalKeys: ReturnType<typeof resolvePhysicalKeys> | undefined;
  return (projectRef) => {
    if (
      input.environmentScopeIds !== null &&
      !input.environmentScopeIds.includes(projectRef.environmentId)
    ) {
      return false;
    }
    if (input.scopeKeys === null && input.hiddenProjectKeys.length === 0) return true;
    physicalKeys ??= resolvePhysicalKeys();
    const projectKey = scopedProjectKey(projectRef);
    return (
      (physicalKeys.scoped === null || physicalKeys.scoped.has(projectKey)) &&
      physicalKeys.hidden?.has(projectKey) !== true
    );
  };
}

export function readSidebarProjectFilter(): (projectRef: ScopedProjectRef) => boolean {
  const uiState = useUiStateStore.getState();
  return createSidebarProjectFilter({
    projects: readProjects(),
    projectGroupingSettings: selectProjectGroupingSettings(getClientSettings()),
    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
    scopeKeys: uiState.sidebarProjectScopeKeys,
    hiddenProjectKeys: uiState.sidebarHiddenProjectKeys,
    environmentScopeIds: uiState.sidebarV2EnvironmentScopeIds,
  });
}

export function resolveDefaultProjectRef(
  projects: ReadonlyArray<EnvironmentProject>,
  projectOrder: readonly string[],
  lastUsedProjectKey: string | null,
  fallbackReady = true,
  // Fork: a remembered project outside the active sidebar filters yields to sidebar order.
  isRememberedProjectVisible: (projectRef: ScopedProjectRef) => boolean = () => true,
  groupingSettings?: ProjectGroupingSettings,
): ScopedProjectRef | null {
  const lastUsed = projects.find(
    (project) =>
      project.archivedAt == null &&
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) === lastUsedProjectKey,
  );
  if (lastUsed) {
    const lastUsedRef = scopeProjectRef(lastUsed.environmentId, lastUsed.id);
    if (isRememberedProjectVisible(lastUsedRef)) return lastUsedRef;
  }
  if (!fallbackReady) return null;
  const liveProjects = projects.filter((project) => project.archivedAt == null);
  const [firstProject] = orderItemsByPreferredIds({
    items: liveProjects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  if (!firstProject) return null;
  const defaultProject = groupingSettings
    ? resolveGroupDefaultProject(firstProject, liveProjects, groupingSettings)
    : firstProject;
  return scopeProjectRef(defaultProject.environmentId, defaultProject.id);
}

export function useHandleNewThread() {
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const [lastUsedProjectKey] = useLocalStorage(
    LAST_USED_PROJECT_STORAGE_KEY,
    null,
    lastUsedProjectKeySchema,
  );
  const defaultProjectFallbackReady = useAtomValue(
    defaultProjectFallbackReadyAtom(lastUsedProjectKey),
  );
  const sidebarProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const sidebarHiddenProjectKeys = useUiStateStore((store) => store.sidebarHiddenProjectKeys);
  const sidebarEnvironmentScopeIds = useUiStateStore((store) => store.sidebarV2EnvironmentScopeIds);
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const routeTarget = useThreadRouteTarget();
  const routeThreadRef = routeTarget?.kind === "server" ? routeTarget.threadRef : null;
  const routeDraftId = routeTarget?.kind === "draft" ? routeTarget.draftId : null;
  const activeThread = useQuietThreadShell(routeThreadRef);
  const getDraftThread = useComposerDraftStore((store) => store.getDraftThread);
  const activeDraftThread = useComposerDraftStore(() =>
    routeTarget
      ? routeTarget.kind === "server"
        ? getDraftThread(routeTarget.threadRef)
        : useComposerDraftStore.getState().getDraftSession(routeTarget.draftId)
      : null,
  );
  const projects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const defaultProjectRef = resolveDefaultProjectRef(
    projects,
    projectOrder,
    lastUsedProjectKey,
    defaultProjectFallbackReady,
    createSidebarProjectFilter({
      projects,
      projectGroupingSettings,
      primaryEnvironmentId,
      scopeKeys: sidebarProjectScopeKeys,
      hiddenProjectKeys: sidebarHiddenProjectKeys,
      environmentScopeIds: sidebarEnvironmentScopeIds,
    }),
    projectGroupingSettings,
  );

  return {
    activeDraftThread,
    activeThread,
    defaultProjectRef,
    defaultProjectFallbackReady,
    handleNewThread,
    routeDraftId,
    routeThreadRef,
  };
}
