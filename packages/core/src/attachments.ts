// An attachment's id, as every URL to it carries it: /<team>/<id>/<name>. A comment's or a description's own link to
// an image opens ClickUp's viewer page; this is how it's matched to the card's attachment, whose link downloads the
// file.
export function attachmentKey(url: string): string {
  try {
    return new URL(url).pathname.split("/")[2] || url;
  } catch {
    return url;
  }
}
