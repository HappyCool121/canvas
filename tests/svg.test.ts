import { test } from "node:test";
import assert from "node:assert/strict";
import { extractSvgs, MAX_SVG_BYTES, svgImage, svgIndex } from "../shared/svg";
import { messageTitle, plainTitle } from "../shared/titles";
import type { Message } from "../shared/types";

const SAMPLE = `<svg viewBox="0 0 100 85" width="100%" xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="56" r="13" fill="#64748b" fill-opacity=".15" stroke="currentColor" /><path d="M42 45 C10 5 90 5 58 45" fill="none" stroke="#3b82f6" stroke-width="2" /><path d="M58 36L58 45L66 41" stroke="#3b82f6" fill="none" stroke-width="2" /><text x="50" y="61" fill="currentColor" font-size="14" text-anchor="middle">a</text></svg>`;
const TOKEN = /!\[(canvas-svg-[a-z0-9]+-\d+)\]\(\)/g;
const tokens = (text: string) => [...text.matchAll(TOKEN)].map((m) => svgIndex(m[1]));
const decoded = (url: string) => decodeURIComponent(url.slice(url.indexOf(",") + 1));

test("inline SVG becomes an image token; the text around it stays", () => {
  const one = extractSvgs(`Here is the diagram:\n${SAMPLE}\nThe loop returns to a.`);
  assert.deepEqual(one.svgs, [{ source: SAMPLE }]);
  assert.deepEqual(tokens(one.text), [0]);
  assert.match(one.text, /^Here is the diagram:\n!\[canvas-svg-[a-z0-9]+-0\]\(\)\nThe loop returns to a\.$/);

  // Several lines, nested <svg>, a self-closing one, and two in a row.
  const multi = `<svg viewBox="0 0 10 10">\n  <svg x="1"><rect width="2" height="2"/></svg>\n\n  <text>b > c</text>\n</svg>`;
  const two = extractSvgs(`${multi}\n\nand <svg width="4" height="4"/> then ${SAMPLE}`);
  assert.deepEqual(two.svgs.map((svg) => svg.source), [multi, `<svg width="4" height="4"/>`, SAMPLE]);
  assert.deepEqual(tokens(two.text), [0, 1, 2]);
  assert.ok(!two.text.includes("<svg"));
});

test("SVG in other code, unclosed or too large is left as it was", () => {
  const code = [
    "```html", SAMPLE, "```",
    "```svg", '<circle r="1"/>', "```",
    "```", `${SAMPLE}\n${SAMPLE}`, "```",
    "```xml", `<note>${SAMPLE}</note>`, "```",
    "```js", `const svg = '${SAMPLE}';`, "```",
    `Inline \`${SAMPLE}\` code.`,
    "",
    `    ${SAMPLE}`,
  ].join("\n");
  assert.deepEqual(extractSvgs(code), { text: code, svgs: [] });
  // An unclosed fence hides everything after it.
  assert.deepEqual(extractSvgs(`\`\`\`svg\n${SAMPLE}`).svgs, []);
  assert.deepEqual(extractSvgs(`<svg viewBox="0 0 1 1"><circle r="1"/>`).svgs, []);
  const huge = `<svg>${"<g/>".repeat(MAX_SVG_BYTES / 4)}</svg>`;
  assert.deepEqual(extractSvgs(huge).svgs, []);
  // Not a picture: <svgfoo> and text that only mentions svg.
  assert.deepEqual(extractSvgs("<svgfoo></svgfoo> svg").svgs, []);
});

// The block a model wrote in an answer the user reported.
const FENCED = `<svg viewBox="0 0 320 95" width="100%" xmlns="http://www.w3.org/2000/svg"><rect x="8" y="28" width="92" height="38" rx="6" stroke="currentColor" stroke-opacity=".5" fill="none" /><rect x="220" y="28" width="92" height="38" rx="6" stroke="currentColor" stroke-opacity=".5" fill="none" /><text x="54" y="51" font-size="14" fill="currentColor" text-anchor="middle">(a,b)</text><text x="266" y="51" font-size="14" fill="currentColor" text-anchor="middle">(x,y)</text><path d="M105 36 H214 M208 30 L214 36 L208 42" stroke="#2563eb" fill="none" stroke-width="1.5" /><path d="M214 59 H105 M111 53 L105 59 L111 65" stroke="#16a34a" fill="none" stroke-width="1.5" /><text x="160" y="25" font-size="13" fill="#2563eb" text-anchor="middle">× c</text><text x="160" y="78" font-size="13" fill="#16a34a" text-anchor="middle">× 1/c</text></svg>`;

test("a code block that holds only an SVG is drawn, with its code kept", () => {
  const answer = `**Symmetry**\n\n\`\`\`svg\n${FENCED}\n\`\`\`\n\n**Transitivity**`;
  const drawn = extractSvgs(answer);
  assert.deepEqual(drawn.svgs, [{ source: FENCED, code: FENCED }]);
  assert.match(drawn.text, /^\*\*Symmetry\*\*\n\n\n!\[canvas-svg-[a-z0-9]+-0\]\(\)\n\n\n\*\*Transitivity\*\*$/);

  // Untagged and ```xml blocks too, with an XML prolog; ~~~ fences; CRLF lines.
  const prolog = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n${SAMPLE}\n`;
  const blocks = extractSvgs(`\`\`\`\n${SAMPLE}\n\`\`\`\n~~~xml\n${prolog}~~~\r\n\`\`\`SVG\r\n${SAMPLE}\r\n\`\`\``);
  assert.deepEqual(blocks.svgs, [{ source: SAMPLE, code: SAMPLE }, { source: SAMPLE, code: prolog.trimEnd() }, { source: SAMPLE, code: SAMPLE }]);
  assert.equal(tokens(blocks.text).length, 3);
  assert.ok(!blocks.text.includes("```") && !blocks.text.includes("~~~"));

  // In a list item the drawing stays in the item.
  const listed = extractSvgs(`1. Symmetry:\n\n   \`\`\`svg\n   ${SAMPLE}\n   \`\`\`\n2. Next`);
  assert.equal(listed.svgs.length, 1);
  assert.match(listed.text, /^1\. Symmetry:\n\n\n {3}!\[canvas-svg-[a-z0-9]+-0\]\(\)\n\n2\. Next$/);
  // Bare and fenced pictures in one answer, in order.
  const both = extractSvgs(`${SAMPLE}\n\n\`\`\`svg\n${FENCED}\n\`\`\``);
  assert.deepEqual(both.svgs.map((svg) => [svg.source === SAMPLE, svg.code !== undefined]), [[true, false], [false, true]]);
});

test("only this page's tokens name a picture", () => {
  assert.equal(svgIndex("canvas-svg-0"), undefined);
  assert.equal(svgIndex("canvas-svg-abcdefgh-0"), undefined);
  assert.equal(svgIndex(undefined), undefined);
  const written = extractSvgs("![canvas-svg-0]() and ![canvas-svg-abcdefgh-0]()");
  assert.deepEqual(written.svgs, []);
  assert.deepEqual(tokens(written.text).filter((i) => i !== undefined), []);
});

test("an SVG image gets a namespace, a size from its viewBox and the text colour", () => {
  const sample = svgImage(SAMPLE, "rgb(26, 26, 26)");
  assert.match(sample.url, /^data:image\/svg\+xml;charset=utf-8,/);
  const svg = decoded(sample.url);
  assert.match(svg, /^<svg width="100" height="85" color="rgb\(26, 26, 26\)" viewBox="0 0 100 85" xmlns="http:\/\/www\.w3\.org\/2000\/svg">/);
  assert.ok(svg.endsWith(SAMPLE.slice(SAMPLE.indexOf(">") + 1)));
  assert.equal(sample.width, undefined, "100% fills the line");
  assert.equal(sample.ratio, 100 / 85);

  const bare = decoded(svgImage(`<svg viewBox='0 0 40 20'><rect width="4"/></svg>`).url);
  assert.match(bare, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="40" height="20" viewBox='0 0 40 20'>/);
  // An author's pixel width is kept, and the height follows the viewBox.
  const sized = svgImage(`<svg width="240px" viewBox="0 0 120 60" stroke-width="2"></svg>`);
  assert.equal(sized.width, 240);
  assert.equal(sized.ratio, 2);
  assert.match(decoded(sized.url), /^<svg xmlns="[^"]+" width="240" height="120" viewBox="0 0 120 60" stroke-width="2">/);
  const fixed = svgImage(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"></svg>`, 'a"<b');
  assert.deepEqual({ width: fixed.width, ratio: fixed.ratio }, { width: 30, ratio: 3 });
  assert.match(decoded(fixed.url), /^<svg color="a&quot;&lt;b" xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="30" height="10">/);
});

test("titles leave out the drawing, or call it an SVG image", () => {
  assert.equal(plainTitle(`Here is the diagram: ${SAMPLE}`), "Here is the diagram:");
  const message = (content: string): Message => ({ id: "m", parentId: null, role: "assistant", content, status: "complete", createdAt: 0 } as Message);
  assert.equal(messageTitle(message(SAMPLE)), "SVG image");
  assert.equal(messageTitle(message(`# Loop\n${SAMPLE}`)), "Loop");
});
