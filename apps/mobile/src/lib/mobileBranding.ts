export type MobileStageLabel = "Dev" | "Nightly";

// Production shows no stage pill: "Alpha" wasted header space, while the
// Dev/Nightly badges still tell side-by-side installs apart.
export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel | null {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (appVariant === "development") return "Dev";
  // oxlint-disable-next-line t3code/no-untranslated-copy -- release channel names
  if (appVariant === "preview") return "Nightly";
  return null;
}
