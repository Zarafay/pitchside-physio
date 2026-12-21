import { expect, it } from "vitest";
import { securityResponseError } from "../packages/contracts/src/security-response.ts";

it.each([
  "",
  "         ",
  "123456789",
  "😀".repeat(5),
  "  " + "😀".repeat(9) + "  ",
])("rejects fewer than ten stored characters: %j", (value) =>
  expect(securityResponseError(value)).toBeTruthy(),
);
it.each([
  "1234567890",
  "😀".repeat(10),
  "  Review done.\nPlease check your sign-ins.  ",
  "a".repeat(2000),
  "😀".repeat(1000),
])("accepts well-formed text within the existing form limit %#", (value) =>
  expect(securityResponseError(value)).toBeNull(),
);
it.each([
  "a".repeat(2001),
  "😀".repeat(1001),
  "Review\u0000completed",
  "Review\ud800completed",
  "Review\udfffcompleted",
  "Review completed\ud800",
])(
  "rejects text that cannot be stored exactly or exceeds the limit %#",
  (value) => expect(securityResponseError(value)).toBeTruthy(),
);
