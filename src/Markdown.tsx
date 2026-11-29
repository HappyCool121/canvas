import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math-extended";
import rehypeKatex from "rehype-katex";
import { visit } from "unist-util-visit";
import type { Root } from "mdast";
import type { Element } from "hast";
import "katex/dist/katex.min.css";
import { extractSvgs, svgImage, svgIndex, withoutSvgs, type ExtractedSvg } from "../shared/svg";

function keepMathFencesLiteral() {
  return (tree: Root) => {
    // rehype-katex also recognizes language-math code fences.
    visit(tree, "code", (node) => {
      if (node.lang === "math") node.lang = null;
    });
  };
}

// A one-line, symbol-free version of Markdown for labels and chips.
export function plainText(markdown: string) {
  return withoutSvgs(markdown)
    .replace(/<[^>]*>/g, "")
    .replace(/[#*_`>|~[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// An SVG from an answer, drawn as an image: it can't run scripts or load
// anything. Its currentColor takes the colour of the text around it. One
// that came as a code block keeps its code a click away.
function SvgFigure({ source, code }: ExtractedSvg) {
  const element = useRef<HTMLSpanElement>(null);
  const [color, setColor] = useState<string>();
  const [showCode, setShowCode] = useState(false);
  useLayoutEffect(() => {
    if (element.current) setColor(getComputedStyle(element.current).color || undefined);
  }, []);
  const { url, width, ratio } = useMemo(() => svgImage(source, color), [source, color]);
  const figure = (
    <span ref={element} className="svg-figure" style={{ width: width ? `${width}px` : "100%", aspectRatio: ratio ? String(ratio) : undefined }}>
      <img src={url} alt="SVG image" draggable={false} decoding="async" />
    </span>
  );
  if (code === undefined) return figure;
  return (
    <div className="svg-figure-block">
      {figure}
      <button type="button" className="svg-code-toggle nodrag nopan" aria-expanded={showCode} onClick={() => setShowCode((shown) => !shown)}>
        {showCode ? "Hide code" : "Show code"}
      </button>
      {showCode && <pre><code className="language-svg">{code}</code></pre>}
    </div>
  );
}

export const Markdown = memo(function Markdown({ content }: { content: string }) {
  const { text, svgs } = useMemo(() => extractSvgs(content), [content]);
  // A paragraph that is only a drawing from a code block: the block goes in
  // its place, since a paragraph can't hold its code.
  const drawingOnly = (node: Element | undefined) => {
    const children = node?.children.filter((child) => !(child.type === "text" && !child.value.trim())) ?? [];
    if (children.length !== 1 || children[0].type !== "element" || children[0].tagName !== "img") return false;
    const index = svgIndex(String(children[0].properties.alt ?? ""));
    return index !== undefined && svgs[index]?.code !== undefined;
  };
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath, keepMathFencesLiteral]}
        rehypePlugins={[[rehypeKatex, { trust: false, maxSize: 20 }]]}
        skipHtml
        components={{
          a: ({ children, ...props }) => (
            <a {...props} className="nodrag nopan" target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
          p: ({ node, children }) => (drawingOnly(node) ? <>{children}</> : <p>{children}</p>),
          img: ({ alt }) => {
            const svg = svgIndex(alt);
            if (svg !== undefined && svgs[svg] !== undefined) return <SvgFigure {...svgs[svg]} />;
            return (
              <span className="image-label">
                [Image: {alt || "external image"}]
              </span>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
