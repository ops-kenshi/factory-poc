// Every modified key as itself. OpenTUI asks for xterm's modifyOtherKeys mode 1, in which tmux still sends ctrl+shift+n
// as ctrl+n and ctrl+3 as esc, so neither could be recorded as a key. Mode 2 sends them as they are (checked in tmux
// with extended-keys on). Terminals with the Kitty keyboard protocol (Ghostty, Kitty) do either way.
import type { CliRenderer } from "@opentui/core";
import { sessionWriter } from "./kitty.ts";

/** Asks for them. Again after renderer.resume(), which asks for mode 1; the renderer turns it off when it quits. */
export const askFullKeys = (renderer: CliRenderer) => sessionWriter(renderer)("\x1b[>4;2m");
