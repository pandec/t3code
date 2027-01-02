import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MARKER = "__T3_NITRO_RELEASE__ ";

const NitroRelease = Schema.Struct({
  archive: Schema.String,
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  nodeVersion: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
});
export type NitroRelease = typeof NitroRelease.Type;

const NitroReleaseJson = Schema.fromJsonString(NitroRelease);
const encode = Schema.encodeSync(NitroReleaseJson);
const decode = Schema.decodeUnknownOption(NitroReleaseJson);

/** `nitro-release.ts` prints this line last; `machine-update.ts` reads it from the output. */
export function encodeNitroRelease(release: NitroRelease): string {
  return `${MARKER}${encode(release)}`;
}

export function parseNitroRelease(output: string): NitroRelease | undefined {
  const line = output.split("\n").findLast((candidate) => candidate.startsWith(MARKER));
  return line === undefined
    ? undefined
    : Option.getOrUndefined(decode(line.slice(MARKER.length).trim()));
}
