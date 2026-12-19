// GitHub sign-in for the PR image uploads (@factory/gh): a browser window to sign in through, and forgetting it.
//
//   POST /gh/login    opens a window to sign into GitHub in, and answers once you have (up to 5 minutes)
//   POST /gh/logout   deletes the browser profile, and with it the session
import { type BrowserDirs, login } from "@factory/gh";
import { existsSync, rmSync } from "node:fs";
import { HttpError, json, type RouteFn } from "./server.ts";

// What to do when Playwright's Chromium isn't installed: its error says to run `playwright install`.
const NO_BROWSER = /Executable doesn't exist|playwright install/i;

export function ghRoutes(route: RouteFn, o: { dirs: BrowserDirs; login?: typeof login }): void {
  route("POST", "/gh/login", async () => {
    try {
      await (o.login ?? login)(o.dirs, "https://github.com", () => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (NO_BROWSER.test(msg)) throw new HttpError(500, "The browser for image uploads isn't installed: run `bunx playwright-core install chromium` in factory's checkout");
      throw new HttpError(500, `Couldn't sign in: ${msg}`);
    }
    return json({ signedIn: true });
  });

  route("POST", "/gh/logout", () => {
    const had = existsSync(o.dirs.profile);
    rmSync(o.dirs.profile, { recursive: true, force: true });
    return json({ signedOut: had });
  });
}
