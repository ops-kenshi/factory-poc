import { expect, test } from "bun:test";
import { guessStatuses } from "./statuses.ts";

test("picks the status sharing the most words, in any order and case", () => {
  expect(guessStatuses(["to do", "AI ready", "ai working", "Ready for Human", "complete"])).toEqual({
    "ready for ai": "AI ready",
    "ai working": "ai working",
    "ready for human": "Ready for Human",
    complete: "complete",
  });
});

test("uses each status once and leaves a step empty when no word matches", () => {
  expect(guessStatuses(["ready for ai", "in progress", "closed"])).toEqual({
    "ready for ai": "ready for ai",
    "ai working": null,
    "ready for human": null,
    complete: null,
  });
});
