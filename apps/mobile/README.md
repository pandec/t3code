# T3 Code Mobile

> [!NOTE]
> To install the released app from the App Store or Google Play, see [Mobile app](../../docs/user/install.md#mobile-app). This guide covers building it from source.

## Quickstart

> [!NOTE]
> Uses native modules so using Expo Go is not supported. You need to use the Expo Dev Client.

This app has three variants:

- `development`: Expo dev client, installable side-by-side as `T3 Code Dev`
- `preview`: persistent internal preview build, installable side-by-side as `T3 Code Preview`
- `production`: store/release build as `T3 Code`

Run commands from `apps/mobile`.

T3 Connect is optional and disabled in a fresh clone. Public configuration belongs in the
repository-root `.env` or `.env.local`, not an `apps/mobile/.env` file. See
[`../../.env.example`](../../.env.example).

## Development

For simulator, emulator, or Android phone development, boot or connect a device, then install the
native client that matches this checkout before starting Metro:

```bash
vp run mobile:install ios [simulator-udid]
# Or: vp run mobile:install android [emulator-or-phone-serial]
vp run dev:client
```

The device argument can be omitted when exactly one device is booted or connected. The helper
compares this checkout's Expo fingerprint and the installed binary with its last install record,
and reuses a matching client. Otherwise it installs the build for that fingerprint from
`~/.cache/t3code/native-clients/artifacts`, then the shared task cache, and builds only when
neither has it. A build runs in the `Mobile Dev Client` workflow (Blacksmith runners with warm
Gradle and ccache state, and a macOS runner for iOS) when `gh` may dispatch workflows on
`pingdotgg/t3code` and HEAD is pushed; the helper waits for the client in the shared cache.
Otherwise, or when HEAD lacks your native edits or `T3_NATIVE_CLIENT_BUILD=local` is set, it builds
on this machine. Main's client is built there on every native change, so most checkouts hit. One
iOS simulator build serves every iPhone and iPad simulator, and one APK per ABI (x86_64 or
arm64-v8a) serves every emulator and phone of that ABI. Build output goes to the log file it prints
(`T3_NATIVE_CLIENT_VERBOSE=1` streams it instead). Builds are shared back when your task-cache login
(`bash infra/task-cache/install.sh`) can write. `T3_NATIVE_CLIENT_CACHE=read` skips the upload and
`off` skips the shared cache. Physical iPhones still use `vp run ios:dev`.

A machine that must never build native clients (one short on memory, or shared with other work)
can make this helper remote-only: create an empty `~/.config/t3-task-cache/remote-only` file, or set
`T3_NATIVE_CLIENT_BUILD=remote`. The file wins over `T3_NATIVE_CLIENT_BUILD=local`, and a file the
helper cannot check counts as present. It still uses installed clients, local and shared cache hits,
and Blacksmith builds (which need the task-cache login and a `gh` that may dispatch the workflow).
When those miss, it fails with the next steps instead of building here or on EAS. Running
`vp run android:dev`, `expo run`, or `./gradlew` directly is not affected.

`--session <name>` installs into an agent-device session opened elsewhere, such as a device pool
or a cloud simulator, instead of a local device: `vp run mobile:install android --session pool-1
--metro http://<this-machine>:8081`. Android defaults to x86_64. Use `--abi arm64-v8a` for ARM.
With a `ci-reader` login, the session host can download the client directly from the shared cache.
If that login is missing or the download fails, the helper resolves the client as for a local
install and sends it to the device. The writer token stays on the caller's machine.
Use `--prepare` to resolve the client before starting a device lease.

For a read-only decision, run `node ../../scripts/mobile-native-client.ts check <ios|android>
[device]`: exit 0 means compatible, 2 means an install is needed, and 1 means an operational error.
An externally installed client is unverified until the helper installs it once.

Start Metro for an already verified dev client:

```bash
vp run dev:client
```

Metro keeps its transform cache between ordinary starts. If the cache itself is causing stale or
invalid output, clear it for one development-client start:

```bash
vp run dev:client:reset
```

Run that reset once after installing or changing the Uniwind dependency patch. Cached transforms
can otherwise reference its previous pnpm package path. Ordinary Metro starts still keep the cache.

Component edits use Fast Refresh. See [mobile development lifecycle](../../docs/internals/13_mobile-development.md)
before changing runtime ownership or refresh behavior.

Build and run the local iOS dev client:

```bash
vp run ios:dev
```

After changing a native dependency patch, rerun CocoaPods before rebuilding an existing iOS
project. pnpm gives each patch hash a new package path; Pods can otherwise keep compiling the
previous directory.

If your Xcode account only has a Personal Team, use a bundle identifier you control and opt into the
reduced-capability local build. Personal Team builds omit the widget and share extensions, push
entitlement, and native Sign in with Apple entitlement; builds without this opt-in are unchanged.

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code.dev \
vp run ios:dev
```

Build and install a self-contained Release app that does not need Metro:

```bash
vp run ios:release
```

This private fork also has stable commands for Bartosz's paid Apple Developer team. Both use
`com.pandec.tools.t3code`, install directly on a connected device, and replace each other.
`ios:local:release` targets the iPhone by default; set `T3CODE_IOS_DEVICE` to another device name
from `xcrun devicectl list devices`:

```bash
# Development build with Metro
vp run ios:local

# Self-contained Release build
vp run ios:local:release
T3CODE_IOS_DEVICE='Bartosz’s iPad' vp run ios:local:release
```

### TestFlight

The fork ships to its own phone through internal TestFlight, which removes the cable from the
loop — `vp run ios:testflight` archives, signs, and uploads, and the build appears in TestFlight a
few minutes later:

```bash
vp run ios:testflight
```

This needs `T3CODE_APPLE_TEAM_ID`, `T3CODE_IOS_BUNDLE_ID`, `T3CODE_ASC_KEY_ID`,
`T3CODE_ASC_ISSUER_ID`, and `T3CODE_ASC_KEY_PATH` in the repository root `.env.local`; see
[`../../.env.example`](../../.env.example). The App Store Connect `.p8` downloads only once, so keep
a backup outside the repository. Before touching build artifacts, the script only checks the key
locally — that it exists, is a readable regular file, and still carries App Store Connect's
`AuthKey_<keyId>.p8` name. The credentials themselves are first exercised seconds into the archive,
when `-allowProvisioningUpdates` contacts the developer portal; that same flag lets the first
distribution create an Apple Distribution certificate and App Store provisioning profiles.

The script always builds the `production` variant, because TestFlight requires the production APNs
entitlement. `T3CODE_FORK_VERSION` supplies the marketing version shown in Settings, and the build
number is derived from the clock in one-minute steps — App Store Connect rejects a repeated build
number, so wait for the next minute before retrying a successful upload.

> [!NOTE]
> Without a fork EAS project (see below), `updates.enabled` is false whenever a custom Apple team
> signs the build, so this route has no OTA updates: every change, JavaScript or native, needs a new
> TestFlight build, and the "check for update" row in Settings stays inert.

Because the TestFlight build shares `com.pandec.tools.t3code` with the cable-installed app, the two
cannot coexist. Delete the side-loaded app before installing from TestFlight. The local SQLite cache
is discarded with it, while paired connections live in the iOS keychain and normally survive.

The Personal Team equivalent also needs a unique bundle identifier:

```bash
T3CODE_IOS_PERSONAL_TEAM=1 \
T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.t3code \
vp run ios:release
```

Build and run the local iOS preview app:

```bash
vp run ios:preview
```

Inspect the resolved Expo config for a variant:

```bash
vp run config:dev
vp run config:preview
```

Run static checks for mobile native code:

```bash
node ../../scripts/mobile-native-static-check.ts
```

The native lint task runs SwiftLint for Swift plus ktlint and detekt for Kotlin. Missing native tools are reported as warnings and skipped locally. CI installs the default toolset from `apps/mobile/Brewfile` before running the native checks.

## EAS Builds

Preview and production variants use Expo fingerprinting so OTA updates only reach binaries with matching native dependencies, config plugins, and patches. CI uses the `preview:dev` profile to reuse a compatible native build when possible.

The development variant uses `appVersion` to avoid recalculating the native fingerprint for each Metro launch manifest. `MOBILE_VERSION_POLICY` can override either default. If you distribute a custom Release build with the development identity and publish OTA updates to it, set `MOBILE_VERSION_POLICY=fingerprint` for both its build and updates. Changing the runtime policy requires a native rebuild for OTA matching; an existing dev client can still load local Metro bundles.

For preview or production EAS environments, set `T3CODE_CLERK_PUBLISHABLE_KEY`,
`T3CODE_CLERK_JWT_TEMPLATE`, and `T3CODE_RELAY_URL`
as EAS environment variables. Expo config maps the canonical values into the mobile build.

Create a PR preview dev-client build manually:

```bash
vp run eas:ios:preview:dev
```

Create a cloud dev-client build:

```bash
vp run eas:ios:dev
```

Create a persistent preview build:

```bash
vp run eas:ios:preview
```

Android equivalents:

```bash
vp run eas:android:dev
vp run eas:android:preview:dev
vp run eas:android:preview
```

### Fork EAS project

Upstream's EAS project serves upstream's app record, so a fork signed by its own Apple team cannot
use it: `app.config.ts` attaches no EAS project and disables updates for those builds. Pointing the
fork at its own Expo account restores the whole pipeline:

```dotenv
# repository root .env.local
T3CODE_EAS_PROJECT_ID=00000000-0000-0000-0000-000000000000
T3CODE_EAS_OWNER=your-expo-account
```

Create the project with `eas init` from `apps/mobile`, then read the id from `eas project:info` and
the account slug from `eas whoami`. With both set, `expo-updates` is enabled and pointed at
`https://u.expo.dev/<project id>`, the variant's channel name (`development`, `preview`, or
`production`) is embedded so locally archived builds look in the right place, and `eas build`,
`eas submit`, and `eas update` all resolve the fork's project.

Publishing a JavaScript-only change to an installed build:

```bash
APP_VARIANT=production eas update --channel production --platform ios --auto
```

The app checks on launch and downloads in the background, so the update applies on the _next_ cold
launch — two launches, no tapping. The "check for update" row in Settings checks, fetches, and
reloads in one tap when that wait is too long.

An update only reaches binaries whose `runtimeVersion` fingerprint matches, which has two
consequences. A change to native dependencies, `patches/`, or a config plugin changes the
fingerprint, so it needs a new binary rather than an update. And the fingerprint differs between
macOS and Linux, so publish from the same OS that built the binary: `eas update` on macOS for
`vp run ios:testflight` builds, and the `Mobile EAS Production` workflow for the builds it produced.
Fork TestFlight builds embed the fingerprint of the clean post-prebuild state (via
`EXPO_UPDATES_FINGERPRINT_OVERRIDE`) rather than letting the Xcode build phase compute it
mid-archive, when build-phase mutations under `ios/Pods` have already shifted the hash away from
what a later `eas update` computes.

iOS build numbers come from two counters that do not talk to each other: `vp run ios:testflight`
derives one from the clock (minutes since 2026), while EAS builds use the project's remote counter
(`appVersionSource: "remote"`), which only increments by one per build. App Store Connect rejects a
build number at or below an already-uploaded one, so after any local TestFlight upload, re-sync the
remote counter to the clock before the next EAS production build:

```bash
node -e 'console.log(Math.floor((Date.now()-Date.UTC(2026,0,1))/60000))' # value for the prompt
APP_VARIANT=production eas build:version:set -p ios
```

That workflow and `Mobile EAS Preview` skip themselves unless an `EXPO_TOKEN` secret is present.
Adding one from the fork's Expo account (Personal access tokens in the Expo dashboard) turns both on:
`workflow_dispatch` for a production build with `--auto-submit` to TestFlight or a production OTA,
and per-PR fingerprint-aware deploys on pull requests labelled `🚀 Mobile Continuous Deployment`.
Cloud iOS builds need the fork's signing credentials in EAS (`eas credentials -p ios`, which signs in
to the Apple account interactively), and `submit.production.ios.ascAppId` in
[`eas.json`](./eas.json) must be the fork's App Store Connect app id, not upstream's.

Android builds through EAS work with the same project and an EAS-generated keystore. Native Google
sign-in stays unavailable there: its client IDs are keyed to upstream's package name and signing
certificate.
