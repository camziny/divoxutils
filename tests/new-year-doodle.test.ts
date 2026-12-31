import test from "node:test";
import assert from "node:assert/strict";
import { getNewYearDoodleYear } from "../src/app/_lib/newYearDoodle";

test("celebrates the upcoming year on December 31", () => {
  assert.equal(getNewYearDoodleYear(new Date("2026-12-31T00:00:00Z")), 2027);
  assert.equal(getNewYearDoodleYear(new Date("2026-12-31T23:59:59Z")), 2027);
});

test("celebrates the current year through January 2", () => {
  assert.equal(getNewYearDoodleYear(new Date("2027-01-01T00:00:00Z")), 2027);
  assert.equal(getNewYearDoodleYear(new Date("2027-01-02T23:59:59Z")), 2027);
});

test("is off for the rest of the year", () => {
  assert.equal(getNewYearDoodleYear(new Date("2026-12-30T23:59:59Z")), null);
  assert.equal(getNewYearDoodleYear(new Date("2027-01-03T00:00:00Z")), null);
  assert.equal(getNewYearDoodleYear(new Date("2027-07-01T00:00:00Z")), null);
});
