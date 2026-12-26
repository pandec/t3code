import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("accepts a single taskId for t3_background_wait", () => {
  const tool = OrchestratorToolkit.tools.t3_background_wait;
  const decode = Schema.decodeUnknownExit(tool.parametersSchema);
  expect(decode({ taskId: "a", needsUserAction: true })).toEqual(
    Exit.succeed({ taskIds: ["a"], waiting: undefined, needsUserAction: true }),
  );
  expect(decode({ taskIds: ["a"], taskId: "b", waiting: false })).toEqual(
    Exit.succeed({ taskIds: ["a", "b"], waiting: false }),
  );
  expect(decode({ waiting: false })).toEqual(Exit.succeed({ waiting: false }));
  // The MCP server rejects arguments the advertised schema does not declare.
  const advertised = Tool.getJsonSchema(tool) as { readonly properties: object };
  expect(Object.keys(advertised.properties)).toEqual([
    "taskIds",
    "taskId",
    "waiting",
    "needsUserAction",
  ]);
});

const parseExample = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const exampleTools = [
  {
    tool: OrchestratorToolkit.tools.delegate_task,
    decode: Schema.decodeUnknownExit(OrchestratorToolkit.tools.delegate_task.parametersSchema),
  },
  {
    tool: OrchestratorToolkit.tools.t3_background_wait,
    decode: Schema.decodeUnknownExit(OrchestratorToolkit.tools.t3_background_wait.parametersSchema),
  },
];

it("publishes schema-valid delegation and background-wait examples", () => {
  for (const { tool, decode } of exampleTools) {
    const example = tool.description?.match(/Example: `([^`]+)`/u)?.[1];
    expect(example).toBeDefined();
    const args = parseExample(example!);
    expect(decode(args)._tag).toBe("Success");
    if (tool.name === "delegate_task") {
      expect(args).toMatchObject({ target: { options: { reasoningEffort: "high" } } });
    } else {
      expect(args).toMatchObject({ taskIds: ["task-123"] });
    }
  }
});
