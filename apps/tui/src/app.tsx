import type { AvailableModel, ThreadListEntry } from "@bb/domain";
import { isUserQuestionPendingInteraction } from "@bb/domain";
import {
  Box,
  Static,
  Text,
  useAnimation,
  useApp,
  useInput,
  usePaste,
  useWindowSize,
} from "ink";
import stringWidth from "string-width";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  composerModeLabel,
  nextComposerMode,
  type AcceptedPath,
  type ComposerMode,
} from "./composer.js";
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
  errorMessage,
  isRunning,
  type SessionState,
  type ThreadSession,
} from "./session.js";
import {
  parseSlashCommand,
  slashCommandHelpLines,
  unescapePrompt,
  type SlashCommand,
} from "./slash-commands.js";
import {
  hintLines,
  queuedText,
  spinnerGlyph,
  statusLine,
  todoLines,
  workingLine,
} from "./status.js";
import {
  applyCompletion,
  commandOptions,
  filterCommands,
  typeaheadContext,
  type CommandOption,
} from "./typeahead.js";
import { wrapToRows } from "./viewport.js";

export { statusLine } from "./status.js";

type Picker =
  | { readonly kind: "help" }
  | {
      readonly kind: "threads";
      readonly threads: readonly ThreadListEntry[];
      readonly index: number;
    }
  | { readonly kind: "model"; readonly index: number }
  | {
      readonly kind: "effort";
      readonly model: AvailableModel;
      readonly index: number;
    }
  | { readonly kind: "queue"; readonly index: number }
  | { readonly kind: "tasks"; readonly index: number };

interface PickerRow {
  readonly label: string;
  readonly detail: string;
  readonly current: boolean;
}

interface PickerView {
  readonly title: string;
  readonly rows: readonly PickerRow[];
  readonly lines: readonly string[];
  readonly hint: string;
}

interface PathOption {
  readonly path: string;
  readonly entryKind: "file" | "directory";
}

type MenuItem =
  | { readonly kind: "command"; readonly option: CommandOption }
  | { readonly kind: "path"; readonly option: PathOption };

const EXIT_CONFIRM_MS = 1500;
const DOUBLE_ESC_MS = 600;
const MAX_INPUT_ROWS = 8;
const MENU_SIZE = 8;
const PICKER_SIZE = 9;
const PATH_SEARCH_DELAY_MS = 120;

function modeColor(mode: ComposerMode): string {
  if (mode.kind === "plan") return "cyan";
  switch (mode.mode) {
    case "accept-edits":
      return "magenta";
    case "auto":
      return "yellow";
    case "full":
      return "red";
  }
}

function pickerView(picker: Picker, state: SessionState): PickerView {
  switch (picker.kind) {
    case "help":
      return {
        title: "Commands and keys",
        rows: [],
        lines: slashCommandHelpLines(),
        hint: "any key closes",
      };
    case "threads":
      return {
        title: "Threads in this folder",
        rows: picker.threads.slice(0, PICKER_SIZE).map((thread) => ({
          label: thread.title ?? thread.titleFallback ?? "(untitled)",
          detail: `${thread.status} · ${thread.id}`,
          current: thread.id === state.threadId,
        })),
        lines:
          picker.threads.length === 0
            ? ["No threads run in this folder yet."]
            : [],
        hint: "↑/↓ or a number · Enter opens · Esc closes",
      };
    case "model": {
      const current = state.composer.model ?? state.execution.model;
      return {
        title: "Model for your next message",
        rows: state.models.map((model) => ({
          label: model.displayName,
          detail: model.description.startsWith(`${model.displayName} · `)
            ? model.description.slice(model.displayName.length + 3)
            : model.description,
          current: model.model === current,
        })),
        lines:
          state.models.length === 0
            ? ["No models are listed for this provider."]
            : [],
        hint: "↑/↓ · Enter picks · Esc closes",
      };
    }
    case "effort": {
      const current =
        state.composer.reasoningLevel ??
        state.execution.reasoningLevel ??
        picker.model.defaultReasoningEffort;
      return {
        title: `Reasoning effort for ${picker.model.displayName}`,
        rows: picker.model.supportedReasoningEfforts.map((effort) => ({
          label: effort.label ?? effort.reasoningEffort,
          detail: effort.description,
          current: effort.reasoningEffort === current,
        })),
        lines: [],
        hint: "↑/↓ · Enter picks · Esc closes",
      };
    }
    case "queue":
      return {
        title: "Queued messages",
        rows: state.queued.map((message) => ({
          label: queuedText(message),
          detail: "",
          current: false,
        })),
        lines: state.queued.length === 0 ? ["Nothing is queued."] : [],
        hint: "Enter sends now · d deletes · Esc closes",
      };
    case "tasks":
      return {
        title: "Background commands",
        rows: state.backgroundCommands.map((task) => ({
          label: task.description,
          detail: task.stoppable
            ? (task.taskStatus ?? "running")
            : `${task.taskStatus ?? "running"} · cannot stop`,
          current: false,
        })),
        lines:
          state.backgroundCommands.length === 0
            ? ["No background commands are running."]
            : [],
        hint: "Enter stops · Esc closes",
      };
  }
}

function pickerIndex(picker: Picker): number {
  return picker.kind === "help" ? 0 : picker.index;
}

function withIndex(picker: Picker, index: number): Picker {
  return picker.kind === "help" ? picker : { ...picker, index };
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
        <Text inverse> </Text>
        <Text dimColor>{props.placeholder}</Text>
      </Text>
    );
  }
  const before = text.slice(0, cursor);
  const at = text[cursor];
  const after = text.slice(cursor + 1);
  return (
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
  );
}

function useClock(intervalMs: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

function WorkingLine(props: { state: SessionState }): React.JSX.Element | null {
  const running = isRunning(props.state.thread);
  const { frame } = useAnimation({ interval: 120, isActive: running });
  const now = useClock(1000, running);
  const line = workingLine(
    props.state,
    Math.max(now, props.state.liveStartedAt ?? 0),
  );
  if (line === null) return null;
  return (
    <Box flexDirection="column">
      <Text wrap="truncate">
        <Text color="magenta">{spinnerGlyph(frame)} </Text>
        <Text color="magenta">{line}</Text>
      </Text>
      {props.state.thinking ? (
        <Text dimColor italic wrap="truncate">
          {"  ∴ "}
          {props.state.thinking}
        </Text>
      ) : null}
    </Box>
  );
}

function Panel(props: {
  title: string;
  rows: readonly PickerRow[];
  lines: readonly string[];
  hint: string;
  index: number | null;
  color: string;
}): React.JSX.Element {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={props.color}
      paddingX={1}
    >
      <Text bold>{props.title}</Text>
      {props.lines.map((line, index) => (
        <Text key={`line-${index}`}>{line}</Text>
      ))}
      {props.rows.map((row, index) => {
        const selected = props.index === index;
        return (
          <Text key={`row-${index}`} wrap="truncate">
            <Text color={selected ? "cyan" : undefined}>
              {selected ? "❯ " : "  "}
              {index < PICKER_SIZE ? `${index + 1}. ` : "   "}
              {row.label}
              {row.current ? " ✔" : ""}
            </Text>
            {row.detail ? <Text dimColor>{`  ${row.detail}`}</Text> : null}
          </Text>
        );
      })}
      {props.hint ? <Text dimColor>{props.hint}</Text> : null}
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
  const [picker, setPicker] = useState<Picker | null>(null);
  const [draft, setDraft] = useState<QuestionDraft | null>(null);
  const [menuIndex, setMenuIndex] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<string | null>(null);
  const [pathResults, setPathResults] = useState<{
    query: string;
    items: readonly PathOption[];
  } | null>(null);
  const [acceptedPaths, setAcceptedPaths] = useState<readonly AcceptedPath[]>(
    [],
  );
  const [editing, setEditing] = useState<{
    readonly previous: EditorState;
  } | null>(null);
  const lastCtrlC = useRef(0);
  const lastEsc = useRef(0);
  const now = useClock(5000, true);

  const running = isRunning(state.thread);
  const mode = session.effectiveMode();
  const interaction = state.interactions[0];
  const interactionView =
    picker === null && interaction !== undefined
      ? describeInteraction(interaction, draft)
      : null;

  const context =
    picker === null && interactionView === null && dismissedAt !== editor.text
      ? typeaheadContext(editor)
      : null;
  const pathQuery = context?.kind === "path" ? context.query : null;

  useEffect(() => {
    if (pathQuery === null) return;
    const timer = setTimeout(() => {
      session
        .searchPaths(pathQuery)
        .then((items) => setPathResults({ query: pathQuery, items }))
        .catch(() => setPathResults({ query: pathQuery, items: [] }));
    }, PATH_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [pathQuery, session]);

  const menu: MenuItem[] =
    context?.kind === "command"
      ? filterCommands(
          commandOptions(state.serverCommands),
          context.query,
          MENU_SIZE,
        ).map((option) => ({
          kind: "command",
          option,
        }))
      : context?.kind === "path" && pathResults?.query === context.query
        ? pathResults.items.map((option) => ({ kind: "path", option }))
        : [];
  const menuSelected = Math.min(menuIndex, Math.max(menu.length - 1, 0));

  const changeEditor = (next: (current: EditorState) => EditorState): void => {
    setMenuIndex(0);
    setEditor(next);
  };
  const edit = (action: EditorAction): void =>
    changeEditor((current) => applyEditorAction(current, action));

  const notifyError = (error: unknown): void =>
    session.setNotice({ kind: "error", text: errorMessage(error) });

  const openModelPicker = (): void => {
    const current = state.composer.model ?? state.execution.model;
    const index = Math.max(
      state.models.findIndex((model) => model.model === current),
      0,
    );
    setPicker({ kind: "model", index });
  };

  const runCommand = (command: SlashCommand): void => {
    switch (command.name) {
      case "help":
        setPicker({ kind: "help" });
        return;
      case "new":
        session.startNew();
        return;
      case "threads":
        session
          .folderThreads()
          .then((threads) => setPicker({ kind: "threads", threads, index: 0 }))
          .catch(notifyError);
        return;
      case "open":
        void session.open(command.threadId);
        return;
      case "model":
        openModelPicker();
        return;
      case "stop":
        void session.stop();
        return;
      case "retry":
        void session.retry();
        return;
      case "compact":
        void session.compact();
        return;
      case "clear":
        void session.clearContext();
        return;
      case "queue":
        setPicker({ kind: "queue", index: 0 });
        return;
      case "tasks":
        setPicker({ kind: "tasks", index: 0 });
        return;
      case "cancel-plan":
        void session.cancelPlan();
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

  const sendText = (text: string): void => {
    setHistory((current) => recordPrompt(current, text));
    setEditor(EMPTY_EDITOR);
    setMenuIndex(0);
    const paths = acceptedPaths;
    setAcceptedPaths([]);
    if (editing !== null) {
      setEditing(null);
      void session.editLastMessage(text);
      return;
    }
    const parsed = parseSlashCommand(
      text,
      new Set(state.serverCommands.map((command) => command.name)),
    );
    if (parsed.kind === "error") {
      session.setNotice({ kind: "error", text: parsed.message });
      return;
    }
    if (parsed.kind === "command") {
      runCommand(parsed.command);
      return;
    }
    void session.submitPrompt(
      parsed.kind === "agent-command" ? text : unescapePrompt(text),
      paths,
    );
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
    sendText(text);
  };

  const acceptMenuItem = (item: MenuItem, run: boolean): void => {
    if (context === null) return;
    if (item.kind === "path") {
      changeEditor((current) =>
        applyCompletion(current, context, `@${item.option.path}`),
      );
      setAcceptedPaths((current) => [...current, item.option]);
      return;
    }
    const { option } = item;
    if (run && option.runOnSelect) {
      sendText(`/${option.name}`);
      return;
    }
    changeEditor((current) =>
      applyCompletion(current, context, `/${option.name}`),
    );
  };

  const choosePickerRow = (current: Picker, index: number): void => {
    switch (current.kind) {
      case "help":
        setPicker(null);
        return;
      case "threads": {
        const thread = current.threads[index];
        if (thread === undefined) return;
        setPicker(null);
        void session.open(thread.id);
        return;
      }
      case "model": {
        const model = state.models[index];
        if (model === undefined) return;
        if (model.supportedReasoningEfforts.length > 1) {
          const effort =
            state.composer.reasoningLevel ??
            state.execution.reasoningLevel ??
            model.defaultReasoningEffort;
          setPicker({
            kind: "effort",
            model,
            index: Math.max(
              model.supportedReasoningEfforts.findIndex(
                (option) => option.reasoningEffort === effort,
              ),
              0,
            ),
          });
          return;
        }
        setPicker(null);
        session.setComposer({ model: model.model, reasoningLevel: null });
        session.setNotice({
          kind: "info",
          text: `Your next message uses ${model.displayName}.`,
        });
        return;
      }
      case "effort": {
        const effort = current.model.supportedReasoningEfforts[index];
        if (effort === undefined) return;
        setPicker(null);
        session.setComposer({
          model: current.model.model,
          reasoningLevel: effort.reasoningEffort,
        });
        session.setNotice({
          kind: "info",
          text: `Your next message uses ${current.model.displayName} with ${effort.label ?? effort.reasoningEffort} effort.`,
        });
        return;
      }
      case "queue": {
        const message = state.queued[index];
        if (message !== undefined) void session.sendQueuedNow(message.id);
        return;
      }
      case "tasks": {
        const task = state.backgroundCommands[index];
        if (task === undefined) return;
        if (!task.stoppable) {
          session.setNotice({
            kind: "error",
            text: "That command cannot be stopped from here.",
          });
          return;
        }
        void session.stopBackgroundCommand(task.itemId);
        return;
      }
    }
  };

  const startEditingLast = (): void => {
    if (
      state.lastUserMessage === null ||
      state.thread?.canEditMessages !== true
    ) {
      session.setNotice({
        kind: "info",
        text: "There is no message to edit here.",
      });
      return;
    }
    setEditing({ previous: editor });
    setEditor({
      text: state.lastUserMessage,
      cursor: state.lastUserMessage.length,
    });
    setAcceptedPaths([]);
  };

  const handleEscape = (): void => {
    const now = Date.now();
    const double = now - lastEsc.current < DOUBLE_ESC_MS;
    lastEsc.current = now;
    if (menu.length > 0) {
      setDismissedAt(editor.text);
      return;
    }
    if (picker !== null) {
      setPicker(null);
      return;
    }
    if (editing !== null) {
      setEditor(editing.previous);
      setEditing(null);
      return;
    }
    if (running) {
      void session.stop();
      return;
    }
    if (!double) {
      if (state.notice !== null) session.setNotice(null);
      return;
    }
    lastEsc.current = 0;
    if (editor.text !== "") {
      changeEditor(() => EMPTY_EDITOR);
      return;
    }
    startEditingLast();
  };

  usePaste((text) => edit({ type: "insert", text }));

  useInput((input, key) => {
    if (key.ctrl && input === "c") {
      if (editor.text !== "" || editing !== null) {
        setEditing(null);
        changeEditor(() => EMPTY_EDITOR);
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
      handleEscape();
      return;
    }
    if (key.tab && key.shift) {
      session.setComposer({
        mode: nextComposerMode(mode, state.permissionCeiling),
      });
      return;
    }
    if (key.ctrl && input === "o") {
      session.setVerbose(!state.verbose);
      return;
    }

    if (picker !== null) {
      if (picker.kind === "help") {
        setPicker(null);
        return;
      }
      const view = pickerView(picker, state);
      const count = view.rows.length;
      const index = Math.min(pickerIndex(picker), Math.max(count - 1, 0));
      if (key.upArrow || key.downArrow) {
        if (count > 0)
          setPicker(
            withIndex(picker, (index + (key.upArrow ? -1 : 1) + count) % count),
          );
        return;
      }
      if (key.return) {
        choosePickerRow(picker, index);
        return;
      }
      if (/^[1-9]$/.test(input)) {
        choosePickerRow(picker, Number(input) - 1);
        return;
      }
      if (picker.kind === "queue" && input === "d") {
        const message = state.queued[index];
        if (message !== undefined) void session.deleteQueued(message.id);
        return;
      }
      return;
    }

    if (menu.length > 0) {
      if (key.upArrow || key.downArrow) {
        setMenuIndex(
          (menuSelected + (key.upArrow ? -1 : 1) + menu.length) % menu.length,
        );
        return;
      }
      const item = menu[menuSelected];
      if (item !== undefined && key.tab) {
        acceptMenuItem(item, false);
        return;
      }
      if (item !== undefined && key.return && !key.shift && !key.meta) {
        acceptMenuItem(item, true);
        return;
      }
    }

    if (editor.text === "" && !key.ctrl && !key.meta) {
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
        changeEditor((current) =>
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
    if (key.backspace)
      return edit(
        key.meta ? { type: "deleteWordLeft" } : { type: "backspace" },
      );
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
      if (editing !== null) return;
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

  const todos = todoLines(state);
  const queuedPreview = state.queued
    .slice(0, 3)
    .map((message) => `↳ ${queuedText(message)}`);
  const tasks = state.backgroundCommands.map(
    (task) => `⏺ ${task.description} (${task.taskStatus ?? "running"})`,
  );
  const hints = hintLines(state, now);

  let panel: {
    title: string;
    rows: readonly PickerRow[];
    lines: readonly string[];
    hint: string;
    index: number | null;
    color: string;
  } | null = null;
  if (picker !== null) {
    const view = pickerView(picker, state);
    panel = {
      ...view,
      index:
        picker.kind === "help"
          ? null
          : Math.min(pickerIndex(picker), Math.max(view.rows.length - 1, 0)),
      color: "gray",
    };
  } else if (interactionView !== null) {
    const view = interactionLines(interactionView);
    panel = {
      title: view.title,
      rows: [],
      lines: view.lines,
      hint: view.hint,
      index: null,
      color: "yellow",
    };
  }

  const placeholder =
    editing !== null
      ? "Edit your message…"
      : interactionView?.kind === "question"
        ? "Type an answer…"
        : state.threadId === null
          ? "Describe the task…"
          : running
            ? "Steer the running turn…"
            : "Reply…";

  const menuLines = menu.map((item) =>
    item.kind === "command"
      ? `/${item.option.name}${item.option.argumentHint ? ` ${item.option.argumentHint}` : ""}  ${item.option.description}`
      : `@${item.option.path}`,
  );

  const inputRows = Math.min(
    countRows(
      editor.text === ""
        ? [""]
        : editor.text.split("\n").map((line) => `${line} `),
      width - 6,
    ),
    MAX_INPUT_ROWS,
  );
  const reserved =
    (running ? 1 + (state.thinking ? 1 : 0) : 0) +
    todos.length +
    (queuedPreview.length > 0 ? queuedPreview.length + 1 : 0) +
    tasks.length +
    countRows(hints, width) +
    (panel === null
      ? 0
      : countRows(
          [
            panel.title,
            ...panel.lines,
            ...panel.rows.map((row) => row.label),
            panel.hint,
          ],
          width - 4,
        ) + 2) +
    (state.notice !== null || state.busy !== null
      ? countRows([state.busy ?? state.notice?.text ?? ""], width)
      : 0) +
    (editing !== null ? 1 : 0) +
    inputRows +
    2 +
    menuLines.length +
    2;
  const liveBudget = Math.max(rows - reserved - 2, 0);
  const liveRows = wrapToRows(state.liveText, width);
  const liveClipped = liveRows.length > liveBudget;
  const liveVisible = liveClipped
    ? liveRows.slice(liveRows.length - Math.max(liveBudget - 1, 0))
    : liveRows;

  return (
    <>
      <Static items={[...state.printed]}>
        {(item) => (
          <Box key={item.key} flexDirection="column" marginBottom={1}>
            <Text>{item.text}</Text>
          </Box>
        )}
      </Static>
      <Box flexDirection="column" width={width}>
        {liveClipped && liveBudget > 0 ? (
          <Text dimColor wrap="truncate">
            {`… ${liveRows.length - liveVisible.length} earlier lines of this turn print to scrollback when it ends`}
          </Text>
        ) : null}
        {liveVisible.length > 0 ? (
          <Text wrap="truncate">{liveVisible.join("\n")}</Text>
        ) : null}
        <WorkingLine state={state} />
        {todos.length > 0 ? (
          <Box flexDirection="column" paddingLeft={2}>
            {todos.map((line, index) => (
              <Text
                key={index}
                dimColor={line.startsWith("☒")}
                strikethrough={line.startsWith("☒")}
                wrap="truncate"
              >
                {line}
              </Text>
            ))}
          </Box>
        ) : null}
        {tasks.map((line, index) => (
          <Text key={`task-${index}`} color="blue" wrap="truncate">
            {line}
          </Text>
        ))}
        {queuedPreview.length > 0 ? (
          <Box flexDirection="column">
            <Text
              dimColor
            >{`${state.queued.length} queued · /queue sends one now or deletes it`}</Text>
            {queuedPreview.map((line, index) => (
              <Text key={`queued-${index}`} wrap="truncate">
                {line}
              </Text>
            ))}
          </Box>
        ) : null}
        {hints.map((line, index) => (
          <Text key={`hint-${index}`} color="yellow">
            {line}
          </Text>
        ))}
        {panel !== null ? <Panel {...panel} /> : null}
        {state.notice !== null || state.busy !== null ? (
          <Text
            color={state.notice?.kind === "error" ? "red" : undefined}
            dimColor={state.notice === null}
          >
            {state.busy ?? state.notice?.text}
          </Text>
        ) : null}
        {editing !== null ? (
          <Text color="yellow">
            Editing your last message · Enter resends it · Esc cancels
          </Text>
        ) : null}
        <Box
          borderStyle="round"
          borderColor={editing !== null ? "yellow" : "gray"}
          paddingX={1}
          flexDirection="row"
        >
          <Box flexShrink={0}>
            <Text>{"> "}</Text>
          </Box>
          <Box flexGrow={1} flexShrink={1}>
            <EditorView editor={editor} placeholder={placeholder} />
          </Box>
        </Box>
        {menuLines.map((line, index) => (
          <Text
            key={`menu-${index}`}
            color={index === menuSelected ? "cyan" : undefined}
            dimColor={index !== menuSelected}
            wrap="truncate"
          >
            {`  ${line}`}
          </Text>
        ))}
        <Text wrap="truncate">
          <Text color={modeColor(mode)}>{composerModeLabel(mode)}</Text>
          <Text dimColor>
            {" (shift+tab to cycle) · / for commands · @ for files"}
          </Text>
        </Text>
        <Text dimColor wrap="truncate">
          {statusLine(state, session.folder.folder)}
        </Text>
      </Box>
    </>
  );
}
