import { expect, test, vi } from "vitest";
import { namePrompt } from "../src/client/name-prompt.ts";

const popup = {};
const panel = {};

function setup(name: string | null = null) {
  const ask = vi.fn();
  const prompt = namePrompt(name, ask);
  // As in a browser, focusing a field reports it to the prompt.
  const field = (surface: object) => {
    const self = { isConnected: true, focus: vi.fn(() => prompt.focused(self, surface)) };
    return self;
  };
  return { ask, prompt, field };
}

test("a known name is never asked for", () => {
  const { ask, prompt, field } = setup("Dana");
  field(popup).focus();
  expect(ask).not.toHaveBeenCalled();
  expect(prompt.author).toBe("Dana");
});

test("the first field asks once and gets the focus back with the name", () => {
  const { ask, prompt, field } = setup();
  const comment = field(popup);
  comment.focus();
  comment.focus();
  prompt.answered("Dana");
  expect(ask).toHaveBeenCalledTimes(1);
  expect(comment.focus).toHaveBeenCalledTimes(3);
  expect(prompt.author).toBe("Dana");
});

test("after a cancel the field gets the focus back, does not ask again, and comments come from Guest", () => {
  const { ask, prompt, field } = setup();
  const comment = field(popup);
  comment.focus();
  prompt.answered();
  expect(comment.focus).toHaveBeenCalledTimes(2);
  prompt.focused(null, popup);
  comment.focus();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(prompt.author).toBe("Guest");
});

test("the next visit asks again: another field, or the same one after the focus was elsewhere", () => {
  const { ask, prompt, field } = setup();
  const comment = field(popup);
  comment.focus();
  prompt.answered();
  field(panel).focus();
  prompt.answered();
  prompt.focused(null, undefined);
  comment.focus();
  expect(ask).toHaveBeenCalledTimes(3);
});

test("a name from the bar is used but moves no focus", () => {
  const { prompt, field } = setup();
  const comment = field(popup);
  comment.focus();
  prompt.answered();
  prompt.answered("Robin");
  expect(comment.focus).toHaveBeenCalledTimes(2);
  expect(prompt.author).toBe("Robin");
});

test("a field that is gone is not focused", () => {
  const { prompt, field } = setup();
  const comment = field(popup);
  comment.focus();
  comment.isConnected = false;
  prompt.answered("Dana");
  expect(comment.focus).toHaveBeenCalledTimes(1);
});

test("a field drawn again in place of a visited one does not ask", () => {
  const { ask, prompt, field } = setup();
  field(panel).focus();
  prompt.answered();
  const redrawn = field(panel);
  prompt.replaced(redrawn);
  redrawn.focus();
  expect(ask).toHaveBeenCalledTimes(1);
});
