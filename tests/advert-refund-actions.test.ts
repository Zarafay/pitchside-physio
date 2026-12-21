import { expect, it } from "vitest";
import { advertRefundCents } from "../packages/contracts/src/advert-refund-actions.ts";

it.each([
  ["0.01", 1],
  ["0.29", 29],
  ["15", 1500],
  ["15.5", 1550],
  [" 15.50 ", 1550],
  ["21474836.47", 2147483647],
])("parses the exact refund cents for %s", (input, cents) => {
  expect(advertRefundCents(String(input))).toBe(cents);
});
it.each([
  "",
  "0",
  "0.00",
  "-1",
  "+15",
  "1e2",
  "0x20",
  "Infinity",
  "NaN",
  "1.005",
  "15,00",
  "1,000.00",
  "€15",
  "1 00",
  "21474836.48",
  "999999999999999999999",
  ".50",
  "15.",
])("rejects ambiguous or unsafe refund amount %s", (input) => {
  expect(advertRefundCents(input)).toBeNull();
});
