import { expect, test } from "bun:test";
import {
  buildKeyboardInputMessage,
  createInputQueue,
  shouldWriteClipboardText,
} from "../../dashboard/src/lib/viewport-keyboard.ts";

type Message = Record<string, unknown>;

test("AltGr and Option character entry preserve text and strip Ctrl+Alt on AltGr", () => {
  // AltGr+Q -> "@" (Ctrl+Alt reported by browser, modifiers=3).
  const altGr = buildKeyboardInputMessage(
    {
      key: "@",
      code: "KeyQ",
      altKey: true,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
    },
    "keyDown",
  );
  expect(altGr.eventType).toBe("keyDown");
  expect(altGr.text).toBe("@");
  expect(Number(altGr.modifiers) & 2).toBe(0);

  // macOS Option+A -> "å" (Alt only).
  const optionA = buildKeyboardInputMessage(
    {
      key: "å",
      code: "KeyA",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    },
    "keyDown",
  );
  expect(optionA.eventType).toBe("keyDown");
  expect(optionA.text).toBe("å");

  // Standard shortcuts stay textless rawKeyDown.
  const ctrlC = buildKeyboardInputMessage(
    {
      key: "c",
      code: "KeyC",
      altKey: false,
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
    },
    "keyDown",
  );
  expect(ctrlC.eventType).toBe("rawKeyDown");
  expect(ctrlC.text).toBe(undefined);
});

test("empty clipboard replies do not overwrite the local clipboard", () => {
  expect(shouldWriteClipboardText("")).toBe(false);
  expect(shouldWriteClipboardText(undefined)).toBe(false);
  expect(shouldWriteClipboardText("copied")).toBe(true);
});

test("input queue holds subsequent Tab and mouse events behind an async paste read", async () => {
  const sent: Message[] = [];
  const queue = createInputQueue((msg) => sent.push(msg));
  const clipboard = Promise.withResolvers<string>();

  const pasteDone = queue.enqueueAsync(async () => {
    const text = await clipboard.promise;
    return { type: "input_insert_text", text };
  });

  queue.enqueue({
    type: "input_keyboard",
    eventType: "rawKeyDown",
    key: "Tab",
  });
  queue.enqueue({
    type: "input_mouse",
    eventType: "mousePressed",
    x: 10,
    y: 20,
  });

  expect(sent.length, "subsequent input must wait while paste is reading clipboard").toBe(0);

  clipboard.resolve("PASTED");
  await pasteDone;
  // Let microtask drain finish queued sync items.
  await Promise.resolve();

  expect(sent.map((m) => [m.type, m.text ?? m.key ?? m.eventType])).toEqual([
    ["input_insert_text", "PASTED"],
    ["input_keyboard", "Tab"],
    ["input_mouse", "mousePressed"],
  ]);
});

test("input queue reset discards an in-flight paste and queued events on session or tab switch", async () => {
  const sent: Message[] = [];
  const queue = createInputQueue((msg) => sent.push(msg));
  const clipboard = Promise.withResolvers<string>();

  const pasteDone = queue.enqueueAsync(async () => {
    const text = await clipboard.promise;
    return { type: "input_insert_text", text };
  });
  queue.enqueue({
    type: "input_keyboard",
    eventType: "rawKeyDown",
    key: "Tab",
  });

  // Simulate switching active session/tab or reconnecting the socket while readText() is pending.
  queue.reset();

  clipboard.resolve("STALE_CLIPBOARD");
  await pasteDone;
  await Promise.resolve();

  expect(sent.length, "stale paste and queued input must not reach the new session").toBe(0);

  // Subsequent input on the new session flows immediately.
  queue.enqueue({
    type: "input_keyboard",
    eventType: "keyDown",
    key: "a",
    text: "a",
  });
  expect(sent.length).toBe(1);
  expect(sent[0]?.key).toBe("a");
});
