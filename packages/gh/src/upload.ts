// Uploading images through GitHub's web UI: the only way to get a user-attachments link, which gh has no command for.
// Nothing is ever posted: each file goes into a PR's description (or comment) box, the link GitHub writes there is
// read back, and the box is cleared.
//
// The browser profile is kept (only yours to read), so GitHub is signed into once, with `<alias> cmd gh login`. Uploads
// run headless and never open a window: when the session has lapsed they stop and say to sign in again.
import { chmodSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { type BrowserContext, chromium, type Locator, type Page } from "playwright-core";

export interface BrowserDirs {
  // The browser profile with the signed-in GitHub session.
  profile: string;
  // Where a failed upload leaves a screenshot and the page's text boxes.
  debug: string;
}

// The comment box on a PR (classic id, then the React composer's labels), or a new PR's description box on the compare
// page.
const BOX = [
  "textarea#new_comment_field",
  "textarea#pull_request_body",
  "textarea[name='pull_request[body]']",
  "textarea[placeholder*='comment' i]",
  "textarea[aria-label*='comment' i]",
  "textarea[placeholder*='markdown' i]",
  "textarea[aria-label*='markdown' i]",
  "textarea[placeholder*='description' i]",
  "textarea[aria-label*='description' i]",
].join(", ");
const ASSET_URL = /https:\/\/[^\s"'()<>]+\/user-attachments\/assets\/[^\s"'()<>]+/;
const SIGN_IN_PATHS = ["/login", "/session", "two-factor", "/sessions/"];
const SIGN_IN_TIMEOUT_MS = 300_000;

export const signingIn = (url: string) => SIGN_IN_PATHS.some((p) => url.includes(p));

export class SignInNeeded extends Error {
  constructor(origin: string) {
    super(`GitHub isn't signed in for image uploads at ${origin}: run \`<alias> cmd gh login\` (\`sf cmd gh login\`, say), then retry`);
  }
}

// channel "chromium": the same browser headless as with a window. Without it Playwright runs headless as
// chrome-headless-shell, which can't read the cookies the windowed one saved, and the sign-in is lost.
async function launch(dirs: BrowserDirs, headless: boolean): Promise<BrowserContext> {
  mkdirSync(dirs.profile, { recursive: true, mode: 0o700 });
  chmodSync(dirs.profile, 0o700);
  return chromium.launchPersistentContext(dirs.profile, { channel: "chromium", headless, viewport: { width: 1280, height: 900 } });
}

const firstPage = async (c: BrowserContext) => c.pages()[0] ?? (await c.newPage());

// A browser signed into GitHub at `origin`, headless. With `window`, a visible one to sign in through (up to 5 minutes)
// when the kept session has lapsed; without, SignInNeeded.
async function signedIn(dirs: BrowserDirs, origin: string, o: { window: boolean; say: (line: string) => void }): Promise<{ context: BrowserContext; page: Page }> {
  let context = await launch(dirs, !o.window);
  let page = await firstPage(context);
  await page.goto(`${origin}/login`, { waitUntil: "domcontentloaded" });
  if (!signingIn(page.url())) return { context, page };
  if (!o.window) {
    await context.close();
    throw new SignInNeeded(origin);
  }
  o.say("Sign into GitHub in the browser window that opened (waiting up to 5 minutes)…");
  await page.waitForURL((url) => !signingIn(url.toString()), { timeout: SIGN_IN_TIMEOUT_MS });
  return { context, page };
}

// A screenshot and the page's text boxes and file inputs, to fix the selectors from rather than guess.
async function debug(page: Page, dirs: BrowserDirs, name: string): Promise<string> {
  try {
    mkdirSync(dirs.debug, { recursive: true, mode: 0o700 });
    await page.screenshot({ path: join(dirs.debug, `${name}.png`), fullPage: true });
    // Runs in the page, so it's a string: factory's types have no DOM.
    const info = await page.evaluate(`({
      url: location.href,
      textareas: [...document.querySelectorAll("textarea")].map((t) => ({ id: t.id, name: t.name, placeholder: t.placeholder, aria: t.getAttribute("aria-label") })),
      fileInputs: [...document.querySelectorAll("input[type=file]")].map((i) => ({ id: i.id })),
    })`);
    await Bun.write(join(dirs.debug, `${name}.json`), JSON.stringify(info, null, 2));
  } catch {
    // The evidence is a nicety; the real error is what's reported.
  }
  return dirs.debug;
}

// `path` dropped into `box`, the link GitHub writes for it read back, the box cleared.
async function uploadOne(page: Page, box: Locator, path: string): Promise<string> {
  await box.click();
  await box.fill("");
  // Classic composer: a file input beside the box. React composer: only a file chooser, opened by its link.
  const input = box.locator("xpath=ancestor::*[.//input[@type='file']][1]//input[@type='file']").first();
  if ((await input.count()) > 0) await input.setInputFiles(path);
  else {
    const chooser = page.waitForEvent("filechooser", { timeout: 15_000 });
    await page.getByText("Paste, drop, or click to add files").last().click();
    await (await chooser).setFiles(path);
  }
  await page.waitForFunction((el: { value: string }) => el.value.includes("/user-attachments/assets/"), await box.elementHandle(), { timeout: 60_000 });
  const url = (await box.inputValue()).match(ASSET_URL)?.[0];
  await box.fill(""); // never posted
  await page.waitForTimeout(300);
  if (!url) throw new Error(`GitHub didn't give a link for ${path}`);
  return url;
}

// The user-attachments link of each file, uploaded through the page at `pageUrl` (a PR's, or the compare page of one
// not opened yet).
export async function uploadImages(pageUrl: string, files: string[], dirs: BrowserDirs, say: (line: string) => void = () => {}): Promise<Record<string, string>> {
  const origin = new URL(pageUrl).origin;
  const { context, page } = await signedIn(dirs, origin, { window: false, say });
  const urls: Record<string, string> = {};
  try {
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" }); // never networkidle: GitHub keeps sockets open
    const box = page.locator(BOX).last();
    try {
      await box.waitFor({ state: "attached", timeout: 45_000 });
    } catch {
      throw new Error(`Couldn't find the text box on ${pageUrl} (what it had: ${await debug(page, dirs, "no-box")})`);
    }
    await box.scrollIntoViewIfNeeded();
    for (const path of files) {
      say(`Uploading ${basename(path)}…`);
      try {
        urls[path] = await uploadOne(page, box, path);
      } catch (err) {
        throw new Error(`Couldn't upload ${path}: ${err instanceof Error ? err.message : String(err)} (what the page had: ${await debug(page, dirs, "upload")})`);
      }
    }
  } finally {
    await context.close();
  }
  return urls;
}

// Signs into GitHub in a window, for the uploads to use from then on.
export async function login(dirs: BrowserDirs, origin = "https://github.com", say: (line: string) => void = console.log): Promise<void> {
  const { context } = await signedIn(dirs, origin, { window: true, say });
  await context.close();
  say("Signed into GitHub for image uploads.");
}
