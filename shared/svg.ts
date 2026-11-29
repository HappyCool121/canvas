import { fences } from "./website";

// Raw HTML in answers is dropped, but an inline <svg> is drawn as a picture.
// It is shown through <img>, where an SVG never runs scripts or event
// handlers and never loads anything from outside.

export const MAX_SVG_BYTES = 512 * 1024;
// Made once per load, so an answer can't write a token that names a picture.
const NONCE = Math.random().toString(36).slice(2, 10);
const TOKEN = new RegExp(`^canvas-svg-${NONCE}-(\\d+)$`);
const OPEN_OR_CLOSE = /<svg(?=[\s>/])|<\/svg\s*>/gi;

// The index of the `>` that ends the tag starting at `start`, skipping quoted values.
function tagEnd(text: string, start: number) {
  let quote = "";
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

// Whether `at` sits in inline code or starts an indented code block line.
function inCode(text: string, at: number) {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const before = text.slice(lineStart, at);
  if ((before.match(/`/g)?.length ?? 0) % 2 === 1) return true;
  return /^( {4,}|\t)\s*$/.test(before);
}

// The end of the <svg> element starting at `start`, after its closing tag, or
// -1 when it never closes.
function elementEnd(text: string, start: number) {
  let depth = 0;
  OPEN_OR_CLOSE.lastIndex = start;
  for (let match; (match = OPEN_OR_CLOSE.exec(text));) {
    if (match[0][1] === "/") {
      depth--;
      if (depth === 0) return match.index + match[0].length;
      continue;
    }
    const end = tagEnd(text, match.index);
    if (end < 0) return -1;
    if (text[end - 1] === "/") {
      if (depth === 0) return end + 1;
    } else depth++;
    OPEN_OR_CLOSE.lastIndex = end + 1;
  }
  return -1;
}

export type ExtractedSvg = { source: string; code?: string };
const PROLOG = /^\s*(<\?xml[^>]*\?>\s*)?(<!doctype\s+svg[^>]*>\s*)?/i;
const DRAWN_FENCES = ["svg", "", "xml"];

// The <svg> element a fenced block holds, when the block is only that: an
// ```svg block, or an untagged or ```xml one, with at most an XML prolog.
function fencedSvg(lang: string, code: string) {
  if (!DRAWN_FENCES.includes(lang) || code.length > MAX_SVG_BYTES) return undefined;
  const body = code.replace(PROLOG, "").trimEnd();
  if (!/^<svg(?=[\s>/])/i.test(body)) return undefined;
  return elementEnd(body, 0) === body.length ? body : undefined;
}

// Swaps each top-level <svg> element outside code, and each code block that
// holds only one, for an image token that `svgIndex` recognises.
export function extractSvgs(markdown: string): { text: string; svgs: ExtractedSvg[] } {
  if (!/<svg[\s>/]/i.test(markdown)) return { text: markdown, svgs: [] };
  const lines = markdown.split("\n");
  const starts: number[] = [];
  for (let i = 0, offset = 0; i < lines.length; offset += lines[i].length + 1, i++) starts.push(offset);
  const fenced = fences(lines.map((line) => line.replace(/\r$/, ""))).map(({ lang, open, close }) => {
    const closed = close < lines.length;
    const code = lines.slice(open + 1, close).join("\n").replace(/\r$/, "");
    return {
      from: starts[open],
      to: closed ? starts[close] + lines[close].length : markdown.length,
      indent: lines[open].match(/^ */)![0],
      svg: closed ? fencedSvg(lang, code) : undefined,
      code,
    };
  });
  const svgs: ExtractedSvg[] = [];
  const token = () => `![canvas-svg-${NONCE}-${svgs.length}]()`;
  let text = "";
  let copied = 0;
  const open = /<svg(?=[\s>/])/gi;
  for (let match; (match = open.exec(markdown));) {
    const at = match.index;
    const fence = fenced.find(({ from, to }) => at >= from && at < to);
    if (fence) {
      open.lastIndex = fence.to;
      if (!fence.svg) continue;
      // The block becomes a paragraph of its own, at the block's indent.
      text += markdown.slice(copied, fence.from) + `\n${fence.indent}${token()}\n`;
      svgs.push({ source: fence.svg, code: fence.code });
      copied = fence.to;
      continue;
    }
    if (inCode(markdown, at)) continue;
    const end = elementEnd(markdown, at);
    if (end < 0) break;
    open.lastIndex = end;
    // Too large to draw: left to be dropped like other HTML.
    if (end - at > MAX_SVG_BYTES) continue;
    text += markdown.slice(copied, at) + token();
    svgs.push({ source: markdown.slice(at, end) });
    copied = end;
  }
  return { text: text + markdown.slice(copied), svgs };
}

// The picture an image token stands for, if it is one.
export function svgIndex(alt: string | undefined) {
  const match = alt ? TOKEN.exec(alt) : null;
  return match ? Number(match[1]) : undefined;
}

const attribute = (head: string, name: string) =>
  head.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>/]+))`, "i"))?.slice(2).find((v) => v !== undefined);
const withoutAttribute = (head: string, name: string) =>
  head.replace(new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>/]+)`, "gi"), "");
const pixels = (value: string | undefined) =>
  value !== undefined && /^\s*\d+(\.\d+)?(px)?\s*$/i.test(value) ? parseFloat(value) : undefined;
const quoted = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

// An <img> source for one extracted SVG.
// `width`: the author's width in pixels, if they set one; otherwise it fills the line.
// `ratio`: width over height, when known, so the space is kept before it loads.
export function svgImage(source: string, color?: string): { url: string; width?: number; ratio?: number } {
  const end = tagEnd(source, 0);
  let head = source.slice(0, end + 1);
  const rest = source.slice(end + 1);
  const box = attribute(head, "viewBox")?.trim().split(/[\s,]+/).map(Number);
  const [boxWidth, boxHeight] = box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0 ? [box[2], box[3]] : [];
  let width = pixels(attribute(head, "width"));
  let height = pixels(attribute(head, "height"));
  const authorWidth = width;
  const set: Record<string, string> = {};
  if (!/\sxmlns\s*=/i.test(head)) set.xmlns = "http://www.w3.org/2000/svg";
  // A size such as 100%, or none: take the size the viewBox describes, so the
  // image has a size and shape of its own.
  if (boxWidth && (width === undefined || height === undefined)) {
    width ??= height !== undefined ? (height * boxWidth) / boxHeight! : boxWidth;
    height ??= (width * boxHeight!) / boxWidth;
    set.width = String(width);
    set.height = String(height);
  }
  // currentColor follows the surrounding text, as it would inline.
  if (color) set.color = color;
  for (const name of Object.keys(set)) head = withoutAttribute(head, name);
  head = head.replace(/^<svg/i, `<svg${Object.entries(set).map(([name, value]) => ` ${name}="${quoted(value)}"`).join("")}`);
  return {
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(head + rest)}`,
    ...(authorWidth ? { width: authorWidth } : {}),
    ...(width && height ? { ratio: width / height } : {}),
  };
}

// Text with each <svg> element removed, for one-line labels.
export const withoutSvgs = (text: string) => text.replace(/<svg(?=[\s>/])[\s\S]*?<\/svg\s*>/gi, " ");
export const hasSvg = (text: string) => /<svg(?=[\s>/])/i.test(text);
