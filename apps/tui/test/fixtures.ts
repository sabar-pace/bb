import type {
  ApprovalPendingInteraction,
  PendingInteractionUserQuestionQuestion,
  UserQuestionPendingInteraction,
} from "@bb/domain";

const base = {
  threadId: "thr_test",
  status: "pending" as const,
  statusReason: null,
  createdAt: 1,
  resolvedAt: null,
  turnId: "turn_1",
  providerId: "claude-code",
  providerThreadId: "provider-thread",
  providerRequestId: "provider-request",
};

export function commandApproval(
  availableDecisions: ApprovalPendingInteraction["payload"]["availableDecisions"] = [
    "allow_once",
    "allow_for_session",
    "deny",
  ],
): ApprovalPendingInteraction {
  return {
    ...base,
    id: "int_command",
    payload: {
      kind: "approval",
      subject: {
        kind: "command",
        itemId: "item_1",
        command: "rm -rf build",
        cwd: "/work",
        actions: [],
        sessionGrant: null,
      },
      reason: "Cleans the build",
      availableDecisions,
    },
    resolution: null,
  };
}

export function question(
  overrides: Partial<PendingInteractionUserQuestionQuestion> & { id: string },
): PendingInteractionUserQuestionQuestion {
  return {
    prompt: `Question ${overrides.id}?`,
    multiSelect: false,
    allowFreeText: false,
    required: true,
    options: [
      { value: "a", label: "Option A" },
      { value: "b", label: "Option B" },
    ],
    ...overrides,
  };
}

export function userQuestion(
  questions: PendingInteractionUserQuestionQuestion[],
): UserQuestionPendingInteraction {
  return {
    ...base,
    id: "int_question",
    payload: { kind: "user_question", questions },
    resolution: null,
  };
}
