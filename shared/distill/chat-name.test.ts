import { expect, test } from "vitest";
import { chatName, plainName } from "./chat-name.ts";

test("a chat's own name is its name, on one line and without path signs", () => {
  expect(chatName("Trip to Rome", "ignored")).toBe("Trip to Rome");
  expect(chatName("a/b:\n c")).toBe("a b: c");
  expect(chatName("x".repeat(90))).toHaveLength(60);
});

test("a nameless chat is its first words, without the ones that hold a path or an address", () => {
  expect(
    chatName(
      undefined,
      "please read /home/x/secret.md and tell me what is wrong with it, now",
    ),
  ).toBe("please read and tell me what is wrong");
  expect(chatName("", "ask bob@example.com about ~/notes")).toBe("ask about");
  expect(chatName(" ", undefined)).toBe("");
});

test("a name or first words that may hold a secret are not used", () => {
  expect(plainName("home wifi hunter22x")).toBe("");
  expect(chatName("home wifi hunter22x", "the plan for monday")).toBe(
    "the plan for monday",
  );
  expect(chatName("", "the wifi of my house at the sea is hunter22x")).toBe("");
});
