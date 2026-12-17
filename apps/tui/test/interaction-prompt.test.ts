import { describe, expect, it } from "vitest";
import {
  approvalChoices,
  describeInteraction,
  pressQuestionDigit,
  resolveApprovalKey,
  startQuestionDraft,
  submitQuestion,
  type QuestionStep,
} from "../src/interaction-prompt.js";
import { commandApproval, question, userQuestion } from "./fixtures.js";

function expectDraft(step: QuestionStep | null) {
  if (step?.kind !== "draft")
    throw new Error(`expected a draft, got ${JSON.stringify(step)}`);
  return step.draft;
}

describe("approvals", () => {
  it("offers only the decisions the interaction accepts", () => {
    const interaction = commandApproval(["allow_once", "deny"]);
    expect(approvalChoices(interaction).map((choice) => choice.key)).toEqual([
      "y",
      "n",
    ]);
    expect(resolveApprovalKey(interaction, "a")).toBeNull();
    expect(resolveApprovalKey(interaction, "N")).toEqual({ decision: "deny" });
    expect(resolveApprovalKey(interaction, "y")).toMatchObject({
      decision: "allow_once",
    });
  });

  it("shows the command and reason", () => {
    const view = describeInteraction(commandApproval(), null);
    expect(view.kind).toBe("approval");
    if (view.kind !== "approval") return;
    expect(view.details.join("\n")).toContain("rm -rf build");
  });
});

describe("questions", () => {
  it("answers a single-select question with its digit and resolves after the last", () => {
    const interaction = userQuestion([
      question({ id: "q1" }),
      question({ id: "q2" }),
    ]);
    const afterFirst = expectDraft(
      pressQuestionDigit(interaction, startQuestionDraft(interaction), 2),
    );
    expect(afterFirst.questionIndex).toBe(1);
    expect(describeInteraction(interaction, afterFirst)).toMatchObject({
      kind: "question",
      position: "2/2",
    });
    expect(pressQuestionDigit(interaction, afterFirst, 1)).toEqual({
      kind: "resolved",
      resolution: {
        kind: "user_answer",
        answers: { q1: { selected: ["b"] }, q2: { selected: ["a"] } },
      },
    });
  });

  it("ignores digits with no option", () => {
    const interaction = userQuestion([question({ id: "q1" })]);
    expect(
      pressQuestionDigit(interaction, startQuestionDraft(interaction), 3),
    ).toBeNull();
  });

  it("toggles multi-select options and submits them with Enter", () => {
    const interaction = userQuestion([
      question({ id: "q1", multiSelect: true }),
    ]);
    let draft = startQuestionDraft(interaction);
    draft = expectDraft(pressQuestionDigit(interaction, draft, 1));
    draft = expectDraft(pressQuestionDigit(interaction, draft, 2));
    draft = expectDraft(pressQuestionDigit(interaction, draft, 1));
    expect(draft.selected).toEqual(["b"]);
    expect(submitQuestion(interaction, draft, "")).toEqual({
      kind: "resolved",
      resolution: { kind: "user_answer", answers: { q1: { selected: ["b"] } } },
    });
  });

  it("takes free text only where the question allows it", () => {
    const strict = userQuestion([question({ id: "q1" })]);
    expect(
      submitQuestion(strict, startQuestionDraft(strict), "maybe"),
    ).toMatchObject({
      kind: "error",
    });
    const open = userQuestion([
      question({ id: "q1", allowFreeText: true, options: [] }),
    ]);
    expect(
      submitQuestion(open, startQuestionDraft(open), "  use pnpm  "),
    ).toEqual({
      kind: "resolved",
      resolution: {
        kind: "user_answer",
        answers: { q1: { selected: [], freeText: "use pnpm" } },
      },
    });
  });

  it("refuses an empty answer to a required question but skips an optional one", () => {
    const required = userQuestion([question({ id: "q1", multiSelect: true })]);
    expect(
      submitQuestion(required, startQuestionDraft(required), ""),
    ).toMatchObject({
      kind: "error",
    });
    const optional = userQuestion([
      question({ id: "q1", multiSelect: true, required: false }),
    ]);
    expect(
      submitQuestion(optional, startQuestionDraft(optional), ""),
    ).toMatchObject({
      kind: "resolved",
    });
  });
});
