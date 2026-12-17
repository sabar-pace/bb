import {
  buildPendingInteractionApprovalResolution,
  formatPendingInteractionSubjectDetailLines,
  formatPendingInteractionSummary,
} from "@bb/core-ui";
import {
  isApprovalPendingInteraction,
  isUserQuestionPendingInteraction,
  type ApprovalPendingInteraction,
  type PendingInteraction,
  type PendingInteractionApprovalDecision,
  type PendingInteractionResolution,
  type PendingInteractionUserAnswer,
  type PendingInteractionUserQuestionQuestion,
  type UserQuestionPendingInteraction,
} from "@bb/domain";

export interface ApprovalChoice {
  readonly key: string;
  readonly label: string;
  readonly decision: PendingInteractionApprovalDecision;
}

export function approvalChoices(
  interaction: ApprovalPendingInteraction,
): ApprovalChoice[] {
  const grant = interaction.payload.subject.kind === "permission_grant";
  const all: ApprovalChoice[] = [
    {
      key: "y",
      label: grant ? "grant for this turn" : "allow once",
      decision: "allow_once",
    },
    {
      key: "a",
      label: grant ? "grant for the session" : "allow for the session",
      decision: "allow_for_session",
    },
    { key: "n", label: "deny", decision: "deny" },
  ];
  return all.filter((choice) =>
    interaction.payload.availableDecisions.includes(choice.decision),
  );
}

export function resolveApprovalKey(
  interaction: ApprovalPendingInteraction,
  key: string,
): PendingInteractionResolution | null {
  const choice = approvalChoices(interaction).find(
    (candidate) => candidate.key === key.toLowerCase(),
  );
  return choice === undefined
    ? null
    : buildPendingInteractionApprovalResolution(interaction, choice.decision);
}

export interface QuestionDraft {
  readonly interactionId: string;
  readonly questionIndex: number;
  readonly answers: Readonly<Record<string, PendingInteractionUserAnswer>>;
  readonly selected: readonly string[];
}

export function startQuestionDraft(
  interaction: UserQuestionPendingInteraction,
): QuestionDraft {
  return {
    interactionId: interaction.id,
    questionIndex: 0,
    answers: {},
    selected: [],
  };
}

export function currentQuestion(
  interaction: UserQuestionPendingInteraction,
  draft: QuestionDraft,
): PendingInteractionUserQuestionQuestion | null {
  return interaction.payload.questions[draft.questionIndex] ?? null;
}

export type QuestionStep =
  | { readonly kind: "draft"; readonly draft: QuestionDraft }
  | {
      readonly kind: "resolved";
      readonly resolution: PendingInteractionResolution;
    }
  | { readonly kind: "error"; readonly message: string };

function answerCurrent(
  interaction: UserQuestionPendingInteraction,
  draft: QuestionDraft,
  answer: PendingInteractionUserAnswer,
): QuestionStep {
  const question = currentQuestion(interaction, draft);
  if (question === null) {
    return { kind: "error", message: "No question to answer." };
  }
  const answers = { ...draft.answers, [question.id]: answer };
  const questionIndex = draft.questionIndex + 1;
  if (questionIndex >= interaction.payload.questions.length) {
    return {
      kind: "resolved",
      resolution: { kind: "user_answer", answers },
    };
  }
  return {
    kind: "draft",
    draft: { ...draft, questionIndex, answers, selected: [] },
  };
}

export function pressQuestionDigit(
  interaction: UserQuestionPendingInteraction,
  draft: QuestionDraft,
  digit: number,
): QuestionStep | null {
  const question = currentQuestion(interaction, draft);
  const option = question?.options?.[digit - 1];
  if (question === null || option === undefined) return null;
  if (!question.multiSelect) {
    return answerCurrent(interaction, draft, { selected: [option.value] });
  }
  const selected = draft.selected.includes(option.value)
    ? draft.selected.filter((value) => value !== option.value)
    : [...draft.selected, option.value];
  return { kind: "draft", draft: { ...draft, selected } };
}

export function submitQuestion(
  interaction: UserQuestionPendingInteraction,
  draft: QuestionDraft,
  text: string,
): QuestionStep {
  const question = currentQuestion(interaction, draft);
  if (question === null) {
    return { kind: "error", message: "No question to answer." };
  }
  const freeText = text.trim();
  if (freeText !== "" && !question.allowFreeText) {
    return {
      kind: "error",
      message: "This question takes one of its options; press its number.",
    };
  }
  const answer: PendingInteractionUserAnswer = {
    selected: [...draft.selected],
    ...(freeText === "" ? {} : { freeText }),
  };
  if (question.required && answer.selected.length === 0 && freeText === "") {
    return {
      kind: "error",
      message: question.allowFreeText
        ? "Type an answer or press an option's number."
        : "Press an option's number.",
    };
  }
  return answerCurrent(interaction, draft, answer);
}

export type InteractionView =
  | {
      readonly kind: "approval";
      readonly interaction: ApprovalPendingInteraction;
      readonly summary: string;
      readonly details: readonly string[];
      readonly choices: readonly ApprovalChoice[];
    }
  | {
      readonly kind: "question";
      readonly interaction: UserQuestionPendingInteraction;
      readonly position: string;
      readonly question: PendingInteractionUserQuestionQuestion;
      readonly selected: readonly string[];
    }
  | {
      readonly kind: "unsupported";
      readonly interaction: PendingInteraction;
      readonly summary: string;
    };

export function describeInteraction(
  interaction: PendingInteraction,
  draft: QuestionDraft | null,
): InteractionView {
  if (isApprovalPendingInteraction(interaction)) {
    return {
      kind: "approval",
      interaction,
      summary: formatPendingInteractionSummary({ interaction }),
      details: formatPendingInteractionSubjectDetailLines(interaction),
      choices: approvalChoices(interaction),
    };
  }
  if (isUserQuestionPendingInteraction(interaction)) {
    const current =
      draft !== null && draft.interactionId === interaction.id
        ? draft
        : startQuestionDraft(interaction);
    const question =
      currentQuestion(interaction, current) ?? interaction.payload.questions[0];
    if (question !== undefined) {
      const total = interaction.payload.questions.length;
      return {
        kind: "question",
        interaction,
        position: total > 1 ? `${current.questionIndex + 1}/${total}` : "",
        question,
        selected: current.selected,
      };
    }
  }
  return {
    kind: "unsupported",
    interaction,
    summary: formatPendingInteractionSummary({ interaction }),
  };
}
