import { expect, test } from "vitest";
import { chatName } from "./chat-name.ts";

test("a chat's own name is its name, on one line and without path signs", () => {
  expect(chatName("Trip to Rome")).toBe("Trip to Rome");
  expect(chatName("Città, day 2")).toBe("Città, day 2");
  expect(chatName("a/b:\n c")).toBe("a b: c");
  expect(chatName("x".repeat(90))).toHaveLength(60);
});

test("a path, a web address and a mail address stay out of it", () => {
  expect(chatName("/home/x/clients/acme")).toBe("");
  expect(chatName("look at '/home/x/My Client/plan.md'")).toBe("look at");
  expect(chatName("tidy ~/notes")).toBe("tidy");
  expect(chatName("tidy $HOME/clients/acme")).toBe("tidy");
  expect(chatName("see www.example.com/private?id=3")).toBe("see");
  expect(chatName("read https://example.com/a?b=c now")).toBe("read");
  expect(chatName("mail to bob@example.com, again")).toBe("mail to again");
  expect(chatName("cad0p/pc-tenant 12")).toBe("cad0p pc-tenant 12");
});

test("a chat without a name, or with one that may hold a secret, has none", () => {
  expect(chatName(undefined)).toBe("");
  expect(chatName(" ")).toBe("");
  expect(chatName("home wifi hunter22x")).toBe("");
});
