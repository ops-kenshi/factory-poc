// Inline terminal prompts (docs/tui-theme.md "Popups and prompts": plain CLI prompts), printed in the terminal's
// own colours like bun init's questions. Each leaves a one-line summary of the answer behind.
export type Choice<T> = { label: string; hint?: string; value: T };

export const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`;
export const DIM = (s: string) => `\x1b[2m${s}\x1b[22m`;
export const GREEN = (s: string) => `\x1b[32m${s}\x1b[39m`;
export const AMBER = (s: string) => `\x1b[33m${s}\x1b[39m`;
export const RED = (s: string) => `\x1b[31m${s}\x1b[39m`;

const out = process.stdout;

// A pick list (copied from portal's server-tui pick.ts): `▶` and bold green on the cursor row, the other rows
// indented as far, a dim keys line under them. Ctrl-C quits.
export function pick<T>(question: string, choices: Choice<T>[], initial = 0): Promise<T> {
  const stdin = process.stdin;
  if (!stdin.isTTY || choices.length === 0) return Promise.resolve(choices[initial]!.value);
  let i = Math.min(initial, choices.length - 1);
  const labelW = Math.max(...choices.map((c) => c.label.length));
  const rows = choices.length + 1; // the choices and the keys line
  const draw = (first: boolean) => {
    if (!first) out.write(`\x1b[${rows}A`);
    choices.forEach((c, n) => {
      const label = c.label.padEnd(labelW);
      const hint = c.hint ? `   ${DIM(c.hint)}` : "";
      out.write(`\x1b[2K${n === i ? GREEN(BOLD(`▶ ${label}`)) : `  ${label}`}${hint}\n`);
    });
    out.write(`\x1b[2K${DIM("j/k move · enter pick")}\n`);
  };
  out.write(`${BOLD(question)}\n\x1b[?25l`);
  draw(true);
  return new Promise((resolve) => {
    stdin.setRawMode(true);
    stdin.resume();
    const done = (v: T | null) => {
      stdin.off("data", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      out.write(`\x1b[${rows + 1}A\x1b[J\x1b[?25h`); // back over the question too
      if (v === null) {
        out.write(`${question} ${DIM("cancelled")}\n`);
        process.exit(130);
      }
      out.write(`${GREEN("✓")} ${question} ${BOLD(choices[i]!.label)}\n`);
      resolve(v);
    };
    const onKey = (buf: Buffer) => {
      const k = buf.toString();
      if (k === "\u0003") return done(null);
      if (k === "\r" || k === "\n") return done(choices[i]!.value);
      if (k === "\u001b[A" || k === "k") i = (i - 1 + choices.length) % choices.length;
      else if (k === "\u001b[B" || k === "j") i = (i + 1) % choices.length;
      else return;
      draw(false);
    };
    stdin.on("data", onKey);
  });
}

// Reads a secret without echoing it: a dot per character, so you can see a paste landed. Paste markers and
// whitespace are dropped. Ctrl-C quits; Ctrl-U clears.
export function askSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  let value = "";
  const draw = () => out.write(`\r\x1b[2K${BOLD(question)} ${value ? "•".repeat(Math.min(value.length, 48)) : DIM("paste it, then enter")}`);
  draw();
  return new Promise((resolve) => {
    stdin.setRawMode(true);
    stdin.resume();
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      out.write("\n");
      resolve(value);
    };
    const onData = (buf: Buffer) => {
      const text = buf.toString("utf8").replace(/\x1b\[20[01]~/g, "");
      for (const ch of text) {
        if (ch === "\u0003") {
          done();
          process.exit(130);
        }
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch === "\u0015") value = "";
        else if (ch > " " && ch !== "\u007f") value += ch;
      }
      draw();
    };
    stdin.on("data", onData);
  });
}

// A one-line question with a default, like bun init's: `Command name (factory) `. Enter keeps the default.
export async function ask(question: string, fallback: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${BOLD(question)} ${DIM(`(${fallback})`)} `)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}
