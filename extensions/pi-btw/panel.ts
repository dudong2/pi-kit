import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  getKeybindings, Input, Key, Markdown, matchesKey, replaceControlCharacters, SelectList, stripTerminalSequences,
  truncateToWidth, visibleWidth, type Component, type Focusable, type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import type { Turn } from "./conversation.ts";

export function cleanText(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function oneLine(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();
}

function interruptKeys() {
  const keys = getKeybindings().getKeys("app.interrupt");
  return keys.length ? keys : [Key.escape];
}

interface PanelOptions {
  terminalRows: () => number;
  redraw: () => void;
  isBusy: () => boolean;
  history: () => Turn[];
  onSelect: (turn: Turn) => void;
  onAsk: (question: string) => void;
  onCopy: () => void;
  onEscape: () => void;
}

export class BtwPanel implements Component, Focusable {
  readonly capturesViewportInput = true;
  private markdown?: Markdown;
  private offset = 0;
  private maxOffset = 0;
  private lastAnswer: string | undefined;
  private answer = "";
  private turn: Turn | undefined;
  private readonly theme: Theme;
  private readonly options: PanelOptions;
  private readonly composer: Input;
  private historyList?: SelectList;
  private historyTurns: Turn[] = [];
  private historyCursor?: Turn;
  private historyOpen = false;
  private hasFocus = false;
  copied = false;

  constructor(theme: Theme, options: PanelOptions) {
    this.theme = theme;
    this.options = options;
    this.composer = new Input({ prompt: "› ", placeholder: "Ask a question…", placeholderStyle: (s) => theme.fg("dim", s) });
    this.composer.onSubmit = (value) => {
      const question = value.trim();
      if (!question || this.options.isBusy()) return;
      this.composer.setValue("");
      this.options.onAsk(question);
    };
  }

  get focused() { return this.hasFocus; }
  set focused(value: boolean) { this.hasFocus = value; }

  view(turn: Turn) {
    this.turn = turn;
    this.historyCursor = turn;
    this.historyOpen = false;
    this.historyList = undefined;
    this.copied = false;
    this.offset = this.maxOffset = 0;
  }

  openHistory() {
    this.historyOpen = true;
    const turns = this.historyTurns = this.options.history();
    if (!turns.length) {
      this.historyList = undefined;
      return;
    }
    const items = turns.map((turn, i) => ({
      value: String(i),
      label: oneLine(turn.question),
      description: turn.status === "complete" ? undefined : turn.status,
    }));
    const list = new SelectList(items, Math.max(1, Math.min(7, Math.floor(this.options.terminalRows() * 0.3))), getSelectListTheme());
    const cursor = this.historyCursor ? turns.indexOf(this.historyCursor) : -1;
    if (cursor >= 0) list.setSelectedIndex(cursor);
    list.onSelectionChange = ({ value }) => { this.historyCursor = turns[Number(value)]; };
    list.onSelect = ({ value }) => this.options.onSelect(turns[Number(value)]);
    this.historyList = list;
  }

  invalidate() {
    this.markdown = undefined;
    this.composer.invalidate();
    this.historyList?.invalidate();
  }

  private scrollAnswer(direction: -1 | 1) {
    this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + direction));
  }

  handleInput(data: string) {
    if (interruptKeys().some((key) => matchesKey(data, key))) {
      this.options.onEscape();
      return;
    }
    if (matchesKey(data, Key.tab)) {
      if (this.historyOpen) {
        if (this.turn) this.historyOpen = false;
        else {
          const latest = this.options.history()[0];
          if (latest) this.options.onSelect(latest);
        }
      } else {
        this.openHistory();
      }
    } else if (this.historyOpen && this.historyList) {
      this.historyList.handleInput(data);
    } else if (!this.historyOpen && matchesKey(data, Key.alt("c"))) {
      this.options.onCopy();
    } else if (!this.historyOpen && (matchesKey(data, Key.up) || matchesKey(data, Key.down))) {
      this.scrollAnswer(matchesKey(data, Key.up) ? -1 : 1);
    } else if (!this.options.isBusy()) {
      this.composer.handleInput(data);
    }
    this.options.redraw();
  }

  handleMouse(event: TuiMouseEvent) {
    if (!this.focused && event.type === "press" && event.button === "left") return { focus: true };
  }

  render(width: number): string[] {
    if (width < 5) return [truncateToWidth("BTW", width)];
    const { theme, turn } = this;
    const busy = this.options.isBusy();
    const inHistory = this.historyOpen;
    const showComposer = !busy && !(inHistory && this.historyList);
    const border = (text: string) => theme.fg("border", text);
    const innerWidth = width - 4;
    const header = truncateToWidth(inHistory ? " /btw history " : ` /btw ${oneLine(turn?.question ?? "")} `, width - 3);
    const row = (text: string) => {
      const content = truncateToWidth(text, innerWidth);
      return border("│") + ` ${content}${" ".repeat(innerWidth - visibleWidth(content))} ` + border("│");
    };

    let footer: string[] = [];
    let body: readonly string[];
    if (inHistory) {
      body = this.historyList?.render(innerWidth) ?? [theme.fg("muted", "No side questions yet.")];
      if (this.historyList) {
        const item = this.historyList.getSelectedItem();
        const turn = item && this.historyTurns[Number(item.value)];
        const line = turn && cleanText(turn.answer).split("\n").find((text) => text.trim());
        if (line) body = [...body, theme.fg("muted", `↳ ${oneLine(line)}`)];
        footer = ["↑↓ browse", "enter open", "tab answer"];
      }
    } else {
      body = this.renderAnswer(innerWidth, showComposer);
      footer = ["tab history"];
      if (this.answer) footer.push(this.copied ? "copied" : "alt+c copy");
    }
    if (showComposer) footer.unshift("enter ask");
    if (!inHistory && this.maxOffset > 0) footer.unshift("↑↓ scroll");
    const interrupt = interruptKeys().map((key) => key === Key.escape ? "esc" : key).join("/");
    footer.unshift(`${interrupt} ${busy ? "cancel BTW" : "close"}`);
    this.composer.focused = this.focused && showComposer;
    return [
      border("╭─") + theme.fg("accent", header) + border("─".repeat(width - 3 - visibleWidth(header)) + "╮"),
      ...body.map(row),
      ...(showComposer ? this.composer.render(innerWidth).map(row) : []),
      row(theme.fg("dim", this.focused ? footer.join(" · ") : "BTW not focused · /btw to reopen")),
      border(`╰${"─".repeat(width - 2)}╯`),
    ];
  }

  private renderAnswer(width: number, showComposer: boolean): readonly string[] {
    const { turn, theme } = this;
    const answer = turn?.answer ?? "";
    if (this.lastAnswer !== answer) {
      this.lastAnswer = answer;
      this.answer = cleanText(answer);
      this.markdown?.setText(this.answer);
    }
    let body: readonly string[] = [];
    if (this.answer) {
      this.markdown ??= new Markdown(this.answer, 0, 0, getMarkdownTheme());
      body = this.markdown.render(width);
    }
    if (turn?.status === "running" && !body.length) body = [theme.fg("muted", "Answering…")];
    const status = turn?.status === "error"
      ? theme.fg("error", oneLine(turn.error ?? "Side request failed."))
      : turn?.status === "cancelled" ? theme.fg("warning", "Cancelled") : undefined;

    // Reserve rows for the card's borders, controls, and main editor.
    const height = Math.max(1, Math.min(10, Math.floor(this.options.terminalRows() * 0.4) - 3 - Number(!!status) - Number(showComposer)));
    this.maxOffset = Math.max(0, body.length - height);
    this.offset = Math.min(this.offset, this.maxOffset);
    const visible = body.slice(this.offset, this.offset + height);
    return status ? [...visible, status] : visible;
  }
}
