// @effect-diagnostics nodeBuiltinImport:off - Expo evaluates this config in plain Node to stamp git build info.
import * as NodeChildProcess from "node:child_process";

import type { ExpoConfig } from "expo/config";

import {
  isAppleTeamId,
  isAppVersion,
  isEasAccountName,
  isEasProjectId,
  isIosBuildNumber,
  isIosBundleIdentifier,
} from "../../scripts/lib/apple-mobile-config.ts";
import { BRAND_ASSET_PATHS } from "../../scripts/lib/brand-assets.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

type AppVariant = "development" | "preview" | "production";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);
// Expo's TypeScript setup otherwise installs `typescript` on every start; we typecheck with tsrs.
process.env.EXPO_NO_TYPESCRIPT_SETUP = "1";

// Stamp the source commit into the bundle so the diagnostics journal's `meta` event can
// map a build back to a commit. EAS build numbers are not recoverable locally and OTA
// update ids only change per published update, so without this a journal pulled off a
// device cannot identify what code produced it. EXPO_PUBLIC_* is inlined at bundle time.
process.env.EXPO_PUBLIC_MOBILE_DIAGNOSTIC_COMMIT = resolveDiagnosticCommit();

const APP_VARIANT = resolveAppVariant(repoEnv.APP_VARIANT);
const isIosPersonalTeamBuild = repoEnv.T3CODE_IOS_PERSONAL_TEAM === "1";
const personalIosAppleTeamId = repoEnv.T3CODE_IOS_PERSONAL_TEAM_ID?.trim();
const customIosAppleTeamId = repoEnv.T3CODE_APPLE_TEAM_ID?.trim().toUpperCase();
const customIosBundleIdentifier = repoEnv.T3CODE_IOS_BUNDLE_ID?.trim();
// EAS project behind OTA updates, cloud builds, and submissions. Upstream builds use
// pingdotgg's project; a fork that ships its own builds points both variables at its
// own Expo account to get the same pipeline. Set them together — the project id alone
// does not tell the EAS CLI which account to authenticate against.
const forkEasProjectId = repoEnv.T3CODE_EAS_PROJECT_ID?.trim();
const forkEasOwner = repoEnv.T3CODE_EAS_OWNER?.trim();
const runtimeVersionPolicy =
  process.env.MOBILE_VERSION_POLICY ??
  (APP_VARIANT === "development" ? "appVersion" : "fingerprint");

const personalTeamBundleIdentifier = repoEnv.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID?.trim();
// Marketing version. Forks that ship their own builds set T3CODE_FORK_VERSION so the
// Settings screen distinguishes them from an upstream build; otherwise upstream's
// T3CODE_MOBILE_VERSION release override, then upstream's version. fingerprint.config.js
// resolves the same precedence.
const appVersion =
  repoEnv.T3CODE_FORK_VERSION?.trim() || repoEnv.T3CODE_MOBILE_VERSION?.trim() || "2.4.1";
// CFBundleVersion. Only set when a build pipeline supplies one: App Store Connect
// rejects a repeat build number, but leaving it unset elsewhere keeps `expo prebuild`
// output stable for local dev builds.
const iosBuildNumber = repoEnv.T3CODE_IOS_BUILD_NUMBER?.trim() || undefined;
const IOS_DEPLOYMENT_TARGET = "18.0";

if (!isAppVersion(appVersion)) {
  throw new Error(
    `T3CODE_FORK_VERSION / T3CODE_MOBILE_VERSION must be three dot-separated integers such as 3.0.29 (received "${appVersion}").`,
  );
}

if (iosBuildNumber !== undefined && !isIosBuildNumber(iosBuildNumber)) {
  throw new Error(
    `T3CODE_IOS_BUILD_NUMBER must be one to three dot-separated integers (received "${iosBuildNumber}").`,
  );
}

// Compiled into the native project. Without a relay, Observe's native side could dispatch to
// Expo's own ingest before observe.ts turns it off; `.invalid` never resolves (RFC 6761).
const observeEndpointUrl = repoEnv.T3CODE_RELAY_URL?.trim()
  ? new URL("/v1/mobile/observe", repoEnv.T3CODE_RELAY_URL.trim()).toString()
  : "https://observe.invalid";

const fromRepoRoot = (relativePath: string) => `../../${relativePath}`;
const androidAdaptiveForeground = "./assets/android-icon-foreground.png";

if (
  isIosPersonalTeamBuild &&
  (!personalTeamBundleIdentifier || !isIosBundleIdentifier(personalTeamBundleIdentifier))
) {
  throw new Error(
    "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID must be a reverse-DNS identifier such as com.example.t3code when T3CODE_IOS_PERSONAL_TEAM=1.",
  );
}

if (
  !isIosPersonalTeamBuild &&
  ((customIosAppleTeamId === undefined) !== (customIosBundleIdentifier === undefined) ||
    (customIosAppleTeamId !== undefined && !isAppleTeamId(customIosAppleTeamId)) ||
    (customIosBundleIdentifier !== undefined && !isIosBundleIdentifier(customIosBundleIdentifier)))
) {
  throw new Error(
    "T3CODE_APPLE_TEAM_ID and T3CODE_IOS_BUNDLE_ID must be provided together with a valid Apple Team ID and reverse-DNS bundle identifier.",
  );
}

if (
  (forkEasProjectId === undefined) !== (forkEasOwner === undefined) ||
  (forkEasProjectId !== undefined && !isEasProjectId(forkEasProjectId)) ||
  (forkEasOwner !== undefined && !isEasAccountName(forkEasOwner))
) {
  throw new Error(
    "T3CODE_EAS_PROJECT_ID and T3CODE_EAS_OWNER must be provided together with the project UUID from `eas project:info` and the Expo account slug that owns it.",
  );
}

const DEVELOPMENT_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.developmentIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#347FF8",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-dev.png",
  androidSplashIcon: "./assets/android-splash-icon-dev.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#00639B",
} as const;

const PREVIEW_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.nightlyIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#111533",
  androidAdaptiveBackgroundImage: "./assets/android-icon-background-nightly.png",
  androidSplashIcon: "./assets/android-splash-icon-nightly.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#7565C7",
} as const;

const RELEASE_ASSETS = {
  appIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIconComposerProject),
  splashIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng),
  androidAdaptiveForeground,
  androidAdaptiveBackgroundColor: "#000000",
  androidAdaptiveBackgroundImage: undefined,
  androidSplashIcon: "./assets/android-splash-icon-prod.png",
  androidMonochromeIcon: "./assets/android-icon-mark.png",
  androidNotificationIcon: "./assets/android-notification-icon.png",
  androidNotificationColor: "#FFFFFF",
} as const;

const VARIANT_CONFIG = {
  development: {
    appName: "T3 Code Dev",
    scheme: "t3code-dev",
    iosBundleIdentifier: "com.t3tools.t3code.dev",
    androidPackage: "com.t3tools.t3code.dev",
    relyingParty: "clerk.t3.codes",
    assets: DEVELOPMENT_ASSETS,
  },
  preview: {
    appName: "T3 Code Preview",
    scheme: "t3code-preview",
    iosBundleIdentifier: "com.t3tools.t3code.preview",
    androidPackage: "com.t3tools.t3code.preview",
    relyingParty: "clerk.t3.codes",
    assets: PREVIEW_ASSETS,
  },
  production: {
    appName: "T3 Code",
    scheme: "t3code",
    iosBundleIdentifier: "com.t3tools.t3code",
    androidPackage: "com.t3tools.t3code",
    relyingParty: "clerk.t3.codes",
    assets: RELEASE_ASSETS,
  },
} as const;

// Explicit override first, then the hash EAS injects for cloud builds, then the local
// checkout. Local builds append `-dirty` when the tree has uncommitted changes, so a
// journal from a hand-built app never claims to be exactly its commit when it is not.
function resolveDiagnosticCommit(): string {
  const explicit = process.env.EXPO_PUBLIC_MOBILE_DIAGNOSTIC_COMMIT?.trim();
  if (explicit) return explicit;

  const easCommit = process.env.EAS_BUILD_GIT_COMMIT_HASH?.trim();
  if (easCommit) return easCommit.slice(0, 12);

  const git = (args: readonly string[]) =>
    NodeChildProcess.execFileSync("git", args, {
      cwd: __dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  try {
    const head = git(["rev-parse", "--short=12", "HEAD"]);
    return git(["status", "--porcelain"]) ? `${head}-dirty` : head;
  } catch {
    // Not a git checkout (a published tarball, a sandboxed build). An absent commit is
    // reported as "unknown" rather than crashing the config.
    return "unknown";
  }
}

function resolveAppVariant(value: string | undefined): AppVariant {
  switch (value) {
    case "development":
    case "preview":
    case "production":
      return value;
    case undefined:
      return "production";
    default:
      throw new Error("APP_VARIANT must be development, preview, or production.");
  }
}

const variant = VARIANT_CONFIG[APP_VARIANT];
// Copied thread links open the app. app.t3.codes/.well-known lists every variant's identifiers.
const HOSTED_APP_HOST = "app.t3.codes";
const iosBundleIdentifier = isIosPersonalTeamBuild
  ? personalTeamBundleIdentifier!
  : (customIosBundleIdentifier ?? variant.iosBundleIdentifier);
const isCustomIosTeamBuild = !isIosPersonalTeamBuild && customIosAppleTeamId !== undefined;

const UPSTREAM_EAS_PROJECT = {
  projectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
  owner: "pingdotgg",
} as const;
// A build can only use an EAS project whose credentials and channels match the app it
// signs, so upstream's project is off-limits once another Apple team or bundle
// identifier is in play. A fork's own project covers every signing configuration.
const easProject =
  forkEasProjectId !== undefined && forkEasOwner !== undefined
    ? { projectId: forkEasProjectId, owner: forkEasOwner }
    : isIosPersonalTeamBuild || isCustomIosTeamBuild
      ? undefined
      : UPSTREAM_EAS_PROJECT;

const dmSansFonts = {
  regular: "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf",
  medium: "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf",
  bold: "@expo-google-fonts/dm-sans/700Bold/DMSans_700Bold.ttf",
} as const;

const mesloFonts = {
  regular: "./assets/fonts/MesloLGS-NF-Regular.ttf",
  bold: "./assets/fonts/MesloLGS-NF-Bold.ttf",
} as const;

const widgetsPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-widgets",
  {
    bundleIdentifier: `${iosBundleIdentifier}.widgets`,
    groupIdentifier: `group.${iosBundleIdentifier}`,
    enablePushNotifications: true,
    // Frequent updates need the iOS entitlement to avoid early throttling.
    frequentUpdates: true,
    enableAndroid: true,
    widgets: [
      {
        name: "SubscriptionUsage",
        displayName: "Subscription usage",
        description: "Subscription quotas from your connected T3 Code environments.",
        ios: {
          configuration: {
            title: "Subscription usage",
            description:
              "Both shows Session and Weekly when available. The Lock Screen shows the tightest selected limit.",
            parameters: {
              codexPeriod: {
                title: "Codex limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
              claudePeriod: {
                title: "Claude limits",
                type: "enum",
                default: "auto",
                values: [
                  { name: "Both", value: "auto" },
                  { name: "Session", value: "session" },
                  { name: "Weekly", value: "weekly" },
                ],
              },
            },
          },
          supportedFamilies: [
            "systemSmall",
            "systemMedium",
            "systemLarge",
            "systemExtraLarge",
            "accessoryRectangular",
          ],
        },
        android: {
          minWidth: 250,
          minHeight: 180,
          minResizeWidth: 180,
          minResizeHeight: 130,
          targetCellWidth: 4,
          targetCellHeight: 3,
          resizeMode: "both",
          // The embedded layout renders before first launch; publishing replaces it with stored props.
          initialLayout: "./src/widgets/SubscriptionUsage.android.tsx",
        },
      },
      {
        name: "AgentActivity",
        displayName: "Agent Activity",
        description: "Shows the current state of active T3 Code agents.",
        android: null,
        ios: {
          supportedFamilies: ["systemSmall", "systemMedium", "accessoryRectangular"],
          // Embeds the layout so the gallery preview and a new widget render
          // before the app has run once; the app replaces it on publish.
          initialLayout: "./src/widgets/AgentActivityWidget.tsx",
        },
      },
    ],
  },
];

const sharingPlugin: NonNullable<ExpoConfig["plugins"]>[number] = [
  "expo-sharing",
  {
    ios: {
      // Personal Teams cannot sign App Groups or extension targets; keep local builds usable.
      enabled: !isIosPersonalTeamBuild,
      extensionBundleIdentifier: `${iosBundleIdentifier}.sharing`,
      appGroupId: `group.${iosBundleIdentifier}`,
      activationRule: {
        supportsText: true,
        supportsWebUrlWithMaxCount: 1,
        supportsImageWithMaxCount: 8,
        supportsMovieWithMaxCount: 8,
        supportsFileWithMaxCount: 8,
      },
    },
    android: {
      enabled: true,
      singleShareMimeTypes: ["*/*"],
      multipleShareMimeTypes: ["*/*"],
    },
  },
];

// Match iOS PostScript names on Android so RN and the native composer share fonts before runtime loading.

const config: ExpoConfig = {
  name: variant.appName,
  slug: "t3-code",
  platforms: ["ios", "android"],
  scheme: variant.scheme,
  version: appVersion,
  runtimeVersion: {
    // Preview/production fingerprint so an OTA only reaches binaries whose native project (deps, config
    // plugins, AND patches/) matches; development skips costly fingerprinting. A Release-built dev
    // client that receives OTAs needs MOBILE_VERSION_POLICY=fingerprint for its build and its updates.
    policy: runtimeVersionPolicy,
  },
  orientation: "portrait",
  icon: variant.assets.appIcon,
  userInterfaceStyle: "automatic",
  updates: {
    enabled: easProject !== undefined && repoEnv.T3CODE_MOBILE_UPDATES_ENABLED !== "0",
    url: `https://u.expo.dev/${(easProject ?? UPSTREAM_EAS_PROJECT).projectId}`,
    checkAutomatically: "ON_LOAD",
    fallbackToCacheTimeout: 0,
    // EAS Build stamps the channel from the eas.json profile it builds. A fork's
    // locally archived build has no profile, so it must embed the channel itself or
    // `eas update --channel` publishes where that binary never looks. Upstream builds
    // all come from EAS, so leave their native output untouched.
    ...(forkEasProjectId !== undefined && process.env.EAS_BUILD !== "true"
      ? { requestHeaders: { "expo-channel-name": APP_VARIANT } }
      : {}),
  },
  ios: {
    icon: variant.assets.iosIcon,
    supportsTablet: true,
    requireFullScreen: process.env.T3_SHOWCASE_CAPTURE_BUILD === "1",
    bundleIdentifier: iosBundleIdentifier,
    ...(iosBuildNumber ? { buildNumber: iosBuildNumber } : {}),
    // Avoid Personal Team fallback: it cannot sign App Groups, Apple sign-in or push entitlements.
    // withIosDevelopmentTeam.cjs stamps the team onto every target's DEVELOPMENT_TEAM.
    ...(isIosPersonalTeamBuild
      ? personalIosAppleTeamId
        ? { appleTeamId: personalIosAppleTeamId }
        : {}
      : {
          appleTeamId: customIosAppleTeamId ?? "ARK85ZXQ4Z",
          associatedDomains: [
            `applinks:${variant.relyingParty}`,
            `webcredentials:${variant.relyingParty}`,
            `applinks:${HOSTED_APP_HOST}`,
          ],
        }),
    // Keyed to the resolved identifier so custom-team and personal builds
    // provision a group they can actually sign, not upstream's bundle id.
    entitlements: {
      "keychain-access-groups": [`$(AppIdentifierPrefix)${iosBundleIdentifier}`],
    },
    infoPlist: {
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: true,
      },
      NSLocalNetworkUsageDescription:
        "Allow T3 Code to connect to T3 Code servers on your local network or tailnet.",
      // Built with the iOS 27 SDK, only view controllers can hide or style the status bar.
      UIViewControllerBasedStatusBarAppearance: true,
      NSPhotoLibraryAddUsageDescription:
        "Allow T3 Code to save images and videos to your photo library.",
      // System picture in picture needs background audio to start and survive outside the app.
      UIBackgroundModes: ["audio"],
      ITSAppUsesNonExemptEncryption: false,
      // Capture builds disable multitasking because iPadOS otherwise ignores orientation requests.
      ...(process.env.T3_SHOWCASE_CAPTURE_BUILD === "1"
        ? {
            "UISupportedInterfaceOrientations~ipad": [
              "UIInterfaceOrientationPortrait",
              "UIInterfaceOrientationPortraitUpsideDown",
              "UIInterfaceOrientationLandscapeLeft",
              "UIInterfaceOrientationLandscapeRight",
            ],
          }
        : {}),
    },
  },
  android: {
    icon: variant.assets.appIcon,
    package: variant.androidPackage,
    ...(repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE
      ? { googleServicesFile: repoEnv.T3CODE_ANDROID_GOOGLE_SERVICES_FILE }
      : {}),
    adaptiveIcon: {
      backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
      ...(variant.assets.androidAdaptiveBackgroundImage
        ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
        : {}),
      foregroundImage: variant.assets.androidAdaptiveForeground,
      monochromeImage: variant.assets.androidMonochromeIcon,
    },
    // JS back dispatch needs RN's Android 16 shim and withAndroidPredictiveBackCompat on Android 13-15.
    predictiveBackGestureEnabled: true,
    // expo-sensors declares this for its pedometer, which the app does not use.
    blockedPermissions: ["android.permission.ACTIVITY_RECOGNITION"],
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        data: [{ scheme: "https", host: HOSTED_APP_HOST, pathPrefix: "/threads/" }],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ],
  },
  web: {
    favicon: variant.assets.appIcon,
  },
  plugins: [
    // Must stay first: it runs after every later plugin's Xcode mods and
    // stamps DEVELOPMENT_TEAM on the targets they create.
    "./plugins/withIosDevelopmentTeam.cjs",
    "expo-asset",
    [
      "expo-audio",
      {
        microphonePermission: "Allow T3 Code to use your microphone for voice input.",
        recordAudioAndroid: true,
        enableBackgroundPlayback: false,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-font",
      {
        ios: {
          fonts: [
            dmSansFonts.regular,
            dmSansFonts.medium,
            dmSansFonts.bold,
            mesloFonts.regular,
            mesloFonts.bold,
          ],
        },
        android: {
          fonts: [
            {
              fontFamily: "DMSans-Regular",
              fontDefinitions: [{ path: dmSansFonts.regular, weight: 400 }],
            },
            {
              fontFamily: "DMSans-Medium",
              fontDefinitions: [{ path: dmSansFonts.medium, weight: 500 }],
            },
            {
              fontFamily: "DMSans-Bold",
              // Android picks fallback glyphs (such as Vietnamese) at the requested weight, so bold text
              // asks for 700; the 400 entry lets a relative bold step (Typeface.BOLD) land on 700 too.
              fontDefinitions: [
                { path: dmSansFonts.bold, weight: 400 },
                { path: dmSansFonts.bold, weight: 700 },
              ],
            },
            {
              // One family for both weights, as on iOS, so fontWeight picks the bold file.
              fontFamily: "MesloLGS-NF-Regular",
              fontDefinitions: [
                { path: mesloFonts.regular, weight: 400 },
                { path: mesloFonts.bold, weight: 700 },
              ],
            },
          ],
        },
      },
    ],
    "expo-secure-store",
    "expo-sqlite",
    // Expo mods of the same type execute in reverse registration order. Keep
    // this before notifications so the Personal Team cleanup runs afterward
    // and removes the push entitlement notifications adds.
    ...(isIosPersonalTeamBuild
      ? ["./plugins/withoutIosPersonalTeamCapabilities.cjs", sharingPlugin]
      : ["./plugins/withShareExtensionDisplayName.cjs", sharingPlugin]),
    [
      "expo-notifications",
      {
        icon: variant.assets.androidNotificationIcon,
        color: variant.assets.androidNotificationColor,
        mode: APP_VARIANT === "development" ? "development" : "production",
      },
    ],
    // Gate Clerk here: withoutIosPersonalTeamCapabilities runs too early to strip its entitlement.
    ["@clerk/expo", { theme: "./clerk-theme.json", appleSignIn: !isIosPersonalTeamBuild }],
    "expo-web-browser",
    [
      "expo-quick-actions",
      {
        androidIcons: {
          shortcut_icon: {
            foregroundImage: variant.assets.androidAdaptiveForeground,
            backgroundColor: variant.assets.androidAdaptiveBackgroundColor,
            ...(variant.assets.androidAdaptiveBackgroundImage
              ? { backgroundImage: variant.assets.androidAdaptiveBackgroundImage }
              : {}),
          },
        },
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Allow T3 Code to access your camera so you can scan pairing QR codes.",
        microphonePermission: false,
        barcodeScannerEnabled: true,
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission: false,
        // `false` makes this plugin add RECORD_AUDIO to blockedPermissions, breaking Android dictation.
        microphonePermission: "Allow T3 Code to use your microphone for voice input.",
      },
    ],
    [
      "expo-splash-screen",
      {
        image: variant.assets.splashIcon,
        resizeMode: "contain",
        backgroundColor: "#ffffff",
        imageWidth: 220,
        dark: {
          image: variant.assets.splashIcon,
          backgroundColor: "#0a0a0a",
        },
        android: {
          // Android 12+ masks the central two thirds of the 288dp canvas; adaptive layers avoid clipped corners.
          image: variant.assets.androidSplashIcon,
          imageWidth: 288,
          dark: { image: variant.assets.androidSplashIcon },
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          minSdkVersion: 24,
          // SDK 58 lacks Kotlin 2.3's runtime-inert annotation. R8 needs explicit InputMerger constructors for widgets.
          extraProguardRules: [
            "-dontwarn kotlin.MustUseReturnValues",
            "-keep class * extends androidx.work.InputMerger { <init>(); }",
          ].join("\n"),
        },
        ios: {
          deploymentTarget: IOS_DEPLOYMENT_TARGET,
          // Precompiled Expo modules assume React Native stays on its prebuilt
          // core. If that artifact probe falls back to source, the resulting
          // app can omit dynamic React frameworks required by the Expo binaries.
          // Build Expo modules from source so either React path stays coherent.
          usePrecompiledModules: false,
          // AppCheckCore 11.3+ includes Swift and needs module maps for these Objective-C dependencies.
          extraPods: [
            { name: "GoogleUtilities", modular_headers: true },
            { name: "RecaptchaInterop", modular_headers: true },
          ],
        },
      },
    ],
    "./plugins/withIosCocoaPodsUuidCache.cjs",
    // Compile out the unused pedometer to avoid an iOS motion purpose string.
    ["expo-sensors", { motionPermission: false }],
    // Mods run in reverse order; expo-widgets must create and wipe the target before assets are added.
    ...(!isIosPersonalTeamBuild
      ? [
          [
            "./plugins/withWidgetLogoAsset.cjs",
            { deploymentTarget: IOS_DEPLOYMENT_TARGET },
          ] satisfies NonNullable<ExpoConfig["plugins"]>[number],
          widgetsPlugin,
        ]
      : []),
    "./plugins/withAndroidNetworkSecurityConfig.cjs",
    "./plugins/withAndroidGradleHeap.cjs",
    "./plugins/withAndroidInputBackground.cjs",
    "./plugins/withAndroidModernPopupMenu.cjs",
    "./plugins/withAndroidModernAlertDialog.cjs",
    "./plugins/withAndroidPredictiveBackCompat.cjs",
    // MainActivity mods run in reverse order; extend the tablet-orientation override.
    "./plugins/withAndroidWindowDisplayMetrics.cjs",
    "./plugins/withAndroidTabletOrientation.cjs",
  ],
  extra: {
    appVariant: APP_VARIANT,
    iosPersonalTeamBuild: isIosPersonalTeamBuild,
    relay: {
      url: repoEnv.T3CODE_RELAY_URL ?? null,
    },
    clerk: {
      publishableKey: repoEnv.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? null,
      jwtTemplate: repoEnv.EXPO_PUBLIC_CLERK_JWT_TEMPLATE ?? null,
    },
    // Clerk reads these exact names at prebuild. Omit unset values: manifest null becomes truthy {}.
    EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: repoEnv.EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME,
    observability: {
      tracesUrl: repoEnv.EXPO_PUBLIC_OTLP_TRACES_URL ?? "https://api.axiom.co/v1/traces",
      tracesDataset: repoEnv.EXPO_PUBLIC_OTLP_TRACES_DATASET ?? null,
      tracesToken: repoEnv.EXPO_PUBLIC_OTLP_TRACES_TOKEN ?? null,
    },
    eas: {
      ...(easProject !== undefined ? { projectId: easProject.projectId } : {}),
      observe: { endpointUrl: observeEndpointUrl },
    },
  },
  ...(easProject !== undefined ? { owner: easProject.owner } : {}),
  experiments: {
    // Metro only runs babel-plugin-react-compiler when this is set; see src/reactCompilerCoverage.test.ts.
    reactCompiler: true,
  },
};

export default config;
