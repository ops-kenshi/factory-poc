import { expect, test } from "bun:test";
import { expandPath, looksLikeGitUrl } from "./repo-input.ts";

test("expandPath expands ~ and resolves relative paths from the given folder", () => {
  expect(expandPath(".", "/work/app", "/home/me")).toBe("/work/app");
  expect(expandPath("", "/work/app", "/home/me")).toBe("/work/app");
  expect(expandPath("../other", "/work/app", "/home/me")).toBe("/work/other");
  expect(expandPath("~", "/work", "/home/me")).toBe("/home/me");
  expect(expandPath("~/dev/x/", "/work", "/home/me")).toBe("/home/me/dev/x");
  expect(expandPath("/abs/path", "/work", "/home/me")).toBe("/abs/path");
});

test("looksLikeGitUrl tells URLs from paths", () => {
  for (const url of ["git@github.com:acme/app.git", "https://github.com/acme/app", "ssh://git@host/app.git", "me@host:app.git"]) {
    expect(looksLikeGitUrl(url)).toBe(true);
  }
  for (const path of [".", "~/dev/app", "/Users/me/app", "../app"]) expect(looksLikeGitUrl(path)).toBe(false);
});
