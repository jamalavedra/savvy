export function isWindows() {
  return document.documentElement.dataset.platform === "windows";
}

export function defaultListeningShortcut() {
  return isWindows() ? "Control+Shift+M" : "Command+Shift+M";
}

/** Punctuation keys as shortcuts name them, by the name of their place on the keyboard. */
const punctuationByPosition: Record<string, string> = {
  Backquote: "`",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
};

/** The same keys by the Windows code that the keyboard layout gives them. */
const punctuationByWindowsCode: Record<number, string> = {
  186: ";",
  187: "=",
  188: ",",
  189: "-",
  190: ".",
  191: "/",
  192: "`",
  219: "[",
  220: "\\",
  221: "]",
  222: "'",
};

/**
 * Names the pressed key for a shortcut. The typed character cannot, because Shift and Option
 * change it: Option+K types "˚". macOS registers a key by its place on the keyboard, Windows by
 * its code in the current layout.
 */
export function shortcutKey(event: KeyboardEvent) {
  if (isWindows()) {
    const letterOrDigit = String.fromCharCode(event.keyCode);
    if (/^[A-Z0-9]$/.test(letterOrDigit)) return letterOrDigit;
    const punctuation = punctuationByWindowsCode[event.keyCode];
    if (punctuation) return punctuation;
  }
  return (
    punctuationByPosition[event.code] ??
    event.code.replace(/^(?:Key|Digit)/, "")
  );
}

export function formatShortcut(value: string) {
  if (isWindows()) {
    return value
      .replace("Command", "Win")
      .replace("Control", "Ctrl")
      .replace("Option", "Alt");
  }
  return value
    .replace("Command", "⌘")
    .replace("Control", "⌃")
    .replace("Option", "⌥")
    .replace("Shift", "⇧")
    .split("+")
    .join(" ");
}
