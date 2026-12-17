import type { ThreadListEntry } from "@bb/domain";
import { isUserQuestionPendingInteraction } from "@bb/domain";
import { Box, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import stringWidth from "string-width";
import { useRef, useState, useSyncExternalStore } from "react";
import {
  EMPTY_EDITOR,
  EMPTY_HISTORY,
  applyEditorAction,
  cursorOnFirstLine,
  cursorOnLastLine,
  moveCursorVertically,
  recordPrompt,
  stepHistory,
  type EditorAction,
  type EditorState,
} from "./editor.js";
import {
  describeInteraction,
  pressQuestionDigit,
  resolveApprovalKey,
  submitQuestion,
  type InteractionView,
  type QuestionDraft,
  type QuestionStep,
} from "./interaction-prompt.js";
import {
  parseSlashCommand,
  slashCommandHelpLines,
  unescapePrompt,
  type SlashCommand,
} from "./slash-commands.js";
import {
  errorMessage,
  type SessionState,
  type ThreadSession,
} from "./session.js";
import { sliceViewport, wrapToRows } from "./viewport.js";

type Panel =
  | { readonly kind: "help" }
  | { readonly kind: "threads"; readonly threads: readonly ThreadListEntry[] };

const EXIT_CONFIRM_MS = 1500;
const MAX_INPUT_ROWS = 8;
const THREAD_PICKER_SIZE = 9;

function isRunning(state: SessionState): boolean {
  const status = state.thread?.status;
  return status === "active" || status === "starting";
}

function formatTokens(count: number): string {
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

export function statusLine(state: SessionState, folder: string): string {
  const parts: string[] = [];
  parts.push(state.thread?.status ?? (state.threadId === null ? "new" : "…"));
  const title = state.thread?.title ?? state.thread?.titleFallback;
  if (title) parts.push(title);
  const provider = state.thread?.providerId;
  if (provider || state.model) {
    parts.push([provider, state.model].filter(Boolean).join(" "));
  }
  parts.push(state.machineName ?? folder);
  if (state.contextUsage !== null) {
    parts.push(
      `${formatTokens(state.contextUsage.used)}/${formatTokens(state.contextUsage.window)} ctx`,
    );
  }
  if (state.threadId !== null) parts.push(state.threadId);
  if (state.connection !== "connected") parts.push(state.connection);
  return parts.join(" · ");
}

function threadPickerLines(threads: readonly ThreadListEntry[]): string[] {
  if (threads.length === 0) return ["No threads run in this folder yet."];
  return threads.slice(0, THREAD_PICKER_SIZE).map((thread, index) => {
    const title = thread.title ?? thread.titleFallback ?? "(untitled)";
    return `${index + 1}  ${title}  · ${thread.status} · ${thread.id}`;
  });
}

function interactionLines(view: InteractionView): {
  title: string;
  lines: string[];
  hint: string;
} {
  switch (view.kind) {
    case "approval":
      return {
        title: view.summary,
        lines: [
          ...view.details,
          ...(view.interaction.payload.reason
            ? [`Reason: ${view.interaction.payload.reason}`]
            : []),
        ],
        hint: view.choices
          .map((choice) => `${choice.key} ${choice.label}`)
          .join(" · "),
      };
    case "question": {
      const { question } = view;
      const options = (question.options ?? []).map((option, index) => {
        const mark = question.multiSelect
          ? view.selected.includes(option.value)
            ? "[x] "
            : "[ ] "
          : "";
        const description = option.description
          ? ` — ${option.description}`
          : "";
        return `${index + 1}  ${mark}${option.label}${description}`;
      });
      const hints = [
        ...(options.length > 0
          ? [question.multiSelect ? "numbers toggle" : "press a number"]
          : []),
        ...(question.allowFreeText ? ["or type an answer"] : []),
        ...(question.multiSelect || question.allowFreeText
          ? ["Enter submits"]
          : []),
      ];
      return {
        title: `${view.position ? `Question ${view.position}: ` : ""}${question.prompt}`,
        lines: options,
        hint: hints.join(" · "),
      };
    }
    case "unsupported":
      return {
        title: view.summary,
        lines: [
          "This request needs a form the TUI cannot show yet.",
          `Answer it in the app, or: bb thread interactions respond ${view.interaction.id} ${view.interaction.threadId} --value <json>`,
        ],
        hint: "",
      };
  }
}

function countRows(lines: readonly string[], width: number): number {
  return lines.reduce(
    (total, line) =>
      total + Math.max(1, Math.ceil(stringWidth(line) / Math.max(width, 1))),
    0,
  );
}

function EditorView(props: {
  editor: EditorState;
  placeholder: string;
}): React.JSX.Element {
  const { text, cursor } = props.editor;
  if (text === "") {
    return (
      <Text>
        <Text color="cyan">› </Text>
        <Text inverse> </Text>
        <Text dimColor>{props.placeholder}</Text>
      </Text>
    );
  }
  const before = text.slice(0, cursor);
  const at = text[cursor];
  const after = text.slice(cursor + 1);
  return (
    <Box flexDirection="row">
      <Text color="cyan">› </Text>
      <Text>
        {before}
        {at === undefined || at === "\n" ? (
          <>
            <Text inverse> </Text>
            {at === "\n" ? "\n" : ""}
          </>
        ) : (
          <Text inverse>{at}</Text>
        )}
        {after}
      </Text>
    </Box>
  );
}

export interface AppProps {
  readonly session: ThreadSession;
}

export function App({ session }: AppProps): React.JSX.Element {
  const state = useSyncExternalStore(session.onChange, session.getState);
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [editor, setEditor] = useState<EditorState>(EMPTY_EDITOR);
  const [history, setHistory] = useState(EMPTY_HISTORY);
  const [scroll, setScroll] = useState(0);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [draft, setDraft] = useState<QuestionDraft | null>(null);
  const lastCtrlC = useRef(0);

  const interaction = state.interactions[0];
  const interactionView =
    panel === null && interaction !== undefined
      ? describeInteraction(interaction, draft)
      : null;

  const edit = (action: EditorAction): void =>
    setEditor((current) => applyEditorAction(current, action));

  const runCommand = (command: SlashCommand): void => {
    switch (command.name) {
      case "help":
        setPanel({ kind: "help" });
        return;
      case "new":
        session.startNew();
        setScroll(0);
        return;
      case "threads":
        session
          .folderThreads()
          .then((threads) => setPanel({ kind: "threads", threads }))
          .catch((error: unknown) =>
            session.setNotice({ kind: "error", text: errorMessage(error) }),
          );
        return;
      case "open":
        setScroll(0);
        void session.open(command.threadId);
        return;
      case "stop":
        void session.stop();
        return;
      case "compact":
        void session.compact();
        return;
      case "move":
        void session.move(command.machine, command.path);
        return;
      case "exit":
        exit();
        return;
    }
  };

  const applyQuestionStep = (step: QuestionStep | null): void => {
    if (step === null || interaction === undefined) return;
    if (step.kind === "error") {
      session.setNotice({ kind: "error", text: step.message });
      return;
    }
    setEditor(EMPTY_EDITOR);
    if (step.kind === "draft") {
      setDraft(step.draft);
      return;
    }
    setDraft(null);
    void session.resolveInteraction(interaction.id, step.resolution);
  };

  const submit = (): void => {
    const text = editor.text;
    if (interactionView?.kind === "question") {
      applyQuestionStep(
        submitQuestion(
          interactionView.interaction,
          draft ?? {
            interactionId: interactionView.interaction.id,
            questionIndex: 0,
            answers: {},
            selected: [],
          },
          text,
        ),
      );
      return;
    }
    if (text.trim() === "") return;
    setHistory((current) => recordPrompt(current, text));
    setEditor(EMPTY_EDITOR);
    const parsed = parseSlashCommand(text);
    if (parsed.kind === "error") {
      session.setNotice({ kind: "error", text: parsed.message });
      return;
    }
    if (parsed.kind === "command") {
      runCommand(parsed.command);
      return;
    }
    setScroll(0);
    void session.submitPrompt(unescapePrompt(text));
  };

  usePaste((text) => edit({ type: "insert", text }));

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (editor.text !== "") {
        setEditor(EMPTY_EDITOR);
        return;
      }
      const now = Date.now();
      if (now - lastCtrlC.current < EXIT_CONFIRM_MS) {
        exit();
        return;
      }
      lastCtrlC.current = now;
      session.setNotice({ kind: "info", text: "Press Ctrl+C again to exit." });
      return;
    }
    if (key.ctrl && input === "d" && editor.text === "") {
      exit();
      return;
    }
    if (key.escape) {
      if (panel !== null) setPanel(null);
      else if (isRunning(state)) void session.stop();
      else session.setNotice(null);
      return;
    }
    if (key.pageUp || key.pageDown) {
      const page = Math.max(rows - 6, 1);
      setScroll((current) =>
        Math.max(current + (key.pageUp ? page : -page), 0),
      );
      return;
    }

    if (editor.text === "" && !key.ctrl && !key.meta) {
      if (panel?.kind === "threads" && /^[1-9]$/.test(input)) {
        const chosen = panel.threads[Number(input) - 1];
        if (chosen !== undefined) {
          setPanel(null);
          setScroll(0);
          void session.open(chosen.id);
        }
        return;
      }
      if (panel !== null && input !== "") {
        setPanel(null);
        return;
      }
      if (interactionView?.kind === "approval") {
        const resolution = resolveApprovalKey(
          interactionView.interaction,
          input,
        );
        if (resolution !== null) {
          void session.resolveInteraction(
            interactionView.interaction.id,
            resolution,
          );
          return;
        }
      }
      if (
        interactionView?.kind === "question" &&
        /^[1-9]$/.test(input) &&
        interaction !== undefined &&
        isUserQuestionPendingInteraction(interaction)
      ) {
        applyQuestionStep(
          pressQuestionDigit(
            interaction,
            draft !== null && draft.interactionId === interaction.id
              ? draft
              : {
                  interactionId: interaction.id,
                  questionIndex: 0,
                  answers: {},
                  selected: [],
                },
            Number(input),
          ),
        );
        return;
      }
    }

    if (key.return) {
      if (key.meta || key.shift) {
        edit({ type: "insert", text: "\n" });
        return;
      }
      if (editor.text.slice(0, editor.cursor).endsWith("\\")) {
        setEditor((current) =>
          applyEditorAction(applyEditorAction(current, { type: "backspace" }), {
            type: "insert",
            text: "\n",
          }),
        );
        return;
      }
      submit();
      return;
    }
    if (input === "\n") return edit({ type: "insert", text: "\n" });
    if (key.backspace) {
      return edit(
        key.meta ? { type: "deleteWordLeft" } : { type: "backspace" },
      );
    }
    if (key.delete) return edit({ type: "delete" });
    if (key.leftArrow) return edit({ type: key.meta ? "wordLeft" : "left" });
    if (key.rightArrow) return edit({ type: key.meta ? "wordRight" : "right" });
    if (key.home) return edit({ type: "lineStart" });
    if (key.end) return edit({ type: "lineEnd" });
    if (key.upArrow || key.downArrow) {
      const direction = key.upArrow ? -1 : 1;
      const atEdge =
        direction === -1 ? cursorOnFirstLine(editor) : cursorOnLastLine(editor);
      if (!atEdge) {
        setEditor((current) => moveCursorVertically(current, direction));
        return;
      }
      const step = stepHistory(history, editor.text, direction);
      if (step !== null) {
        setHistory(step.history);
        setEditor({ text: step.text, cursor: step.text.length });
      }
      return;
    }
    if (key.ctrl) {
      switch (input) {
        case "a":
          return edit({ type: "lineStart" });
        case "e":
          return edit({ type: "lineEnd" });
        case "u":
          return edit({ type: "deleteToLineStart" });
        case "k":
          return edit({ type: "deleteToLineEnd" });
        case "w":
          return edit({ type: "deleteWordLeft" });
        case "l":
          return setScroll(0);
        default:
          return;
      }
    }
    if (key.meta) {
      if (input === "b") return edit({ type: "wordLeft" });
      if (input === "f") return edit({ type: "wordRight" });
      return;
    }
    if (key.tab || input === "") return;
    edit({ type: "insert", text: input });
  });

  const width = Math.max(columns, 20);

  let panelTitle = "";
  let panelLines: string[] = [];
  let panelHint = "";
  if (panel?.kind === "help") {
    panelTitle = "Commands";
    panelLines = slashCommandHelpLines();
    panelHint = "any key closes";
  } else if (panel?.kind === "threads") {
    panelTitle = "Threads in this folder";
    panelLines = threadPickerLines(panel.threads);
    panelHint = "press a number to open · Esc closes";
  } else if (interactionView !== null) {
    ({
      title: panelTitle,
      lines: panelLines,
      hint: panelHint,
    } = interactionLines(interactionView));
  }
  const showPanel = panel !== null || interactionView !== null;
  const panelRows = showPanel
    ? countRows(
        [panelTitle, ...panelLines, ...(panelHint ? [panelHint] : [])],
        width - 4,
      ) + 2
    : 0;
  const inputRows = Math.min(
    countRows(
      editor.text === ""
        ? [""]
        : editor.text.split("\n").map((line) => `› ${line} `),
      width,
    ),
    MAX_INPUT_ROWS,
  );
  const noticeRows = state.notice !== null || state.busy !== null ? 1 : 0;
  const transcriptHeight = Math.max(
    rows - panelRows - inputRows - noticeRows - 2,
    1,
  );

  const emptyTranscript =
    state.threadId === null
      ? `New thread in ${session.folder.folder}. Type a prompt and press Enter. /help lists commands.`
      : "Loading…";
  const transcriptRows = wrapToRows(
    state.transcript === "" ? emptyTranscript : state.transcript,
    width,
  );
  const view = sliceViewport(transcriptRows, transcriptHeight, scroll);
  const topNote =
    view.above > 0 || (view.offset === 0 && state.olderHistoryOmitted)
      ? view.above > 0
        ? `↑ ${view.above} more rows (PgUp)`
        : "Older turns not loaded."
      : null;
  const visibleRows = topNote === null ? view.rows : view.rows.slice(1);

  const placeholder =
    interactionView?.kind === "question"
      ? "Type an answer…"
      : state.threadId === null
        ? "Describe the task…"
        : isRunning(state)
          ? "Steer the running turn… (Esc stops)"
          : "Reply…";

  return (
    <Box flexDirection="column" width={width} height={rows}>
      <Box flexDirection="column" height={transcriptHeight} overflow="hidden">
        {topNote !== null ? <Text dimColor>{topNote}</Text> : null}
        <Text wrap="truncate">{visibleRows.join("\n")}</Text>
      </Box>
      {showPanel ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={interactionView !== null ? "yellow" : "gray"}
          paddingX={1}
        >
          <Text bold>{panelTitle}</Text>
          {panelLines.map((line, index) => (
            <Text key={index}>{line}</Text>
          ))}
          {panelHint ? <Text dimColor>{panelHint}</Text> : null}
        </Box>
      ) : null}
      {noticeRows > 0 ? (
        <Text
          color={state.notice?.kind === "error" ? "red" : undefined}
          dimColor={state.notice === null}
          wrap="truncate"
        >
          {state.busy ?? state.notice?.text}
        </Text>
      ) : null}
      <Text dimColor wrap="truncate">
        {"─".repeat(width)}
      </Text>
      <EditorView editor={editor} placeholder={placeholder} />
      <Text dimColor wrap="truncate">
        {statusLine(state, session.folder.folder)}
        {view.offset > 0
          ? ` · scrolled ${view.offset} rows (PgDn / Ctrl+L)`
          : ""}
      </Text>
    </Box>
  );
}
