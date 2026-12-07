import { describe, expect, it } from "vite-plus/test";

import { requestBulkThreadUnpinConfirmation } from "./useThreadActions";

describe("requestBulkThreadUnpinConfirmation", () => {
  it("skips the dialog when confirmation is disabled", async () => {
    let callCount = 0;
    const result = await requestBulkThreadUnpinConfirmation({
      enabled: false,
      count: 3,
      confirm: async () => {
        callCount += 1;
        return false;
      },
    });

    expect(result).toMatchObject({ _tag: "Success", value: true });
    expect(callCount).toBe(0);
  });

  it("asks once for the whole batch and returns the decision", async () => {
    const messages: string[] = [];
    const result = await requestBulkThreadUnpinConfirmation({
      enabled: true,
      count: 3,
      confirm: async (message) => {
        messages.push(message);
        return false;
      },
    });

    expect(messages).toEqual([
      "Unpin 3 threads?\nThis will move these threads out of your pinned section.",
    ]);
    expect(result).toMatchObject({ _tag: "Success", value: false });
  });

  it("uses the singular label for one pinned row", async () => {
    let message = "";
    await requestBulkThreadUnpinConfirmation({
      enabled: true,
      count: 1,
      confirm: async (nextMessage) => {
        message = nextMessage;
        return true;
      },
    });

    expect(message).toMatch(/^Unpin 1 thread\?/);
  });
});
