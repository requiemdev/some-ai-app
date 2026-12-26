import { memo, useEffect, useMemo, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import Markdown from "react-markdown";
import type { Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createLowlight } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// each brings its own aliases: js, jsx, ts, tsx, html, sh, yml, toml and so on
const lowlight = createLowlight({
  bash, css, diff, dockerfile, go, graphql, ini, java, javascript, json, markdown,
  php, python, ruby, rust, scss, shell, sql, typescript, xml, yaml,
});
lowlight.registerAlias({ xml: ["vue", "svelte"], ini: ["env"] });

type Nodes = ReturnType<typeof lowlight.highlight>["children"];

const colored = (nodes: Nodes): ReactNode[] =>
  nodes.map((n, i) =>
    n.type === "element" ? (
      <span key={i} className={(n.properties.className as string[]).join(" ")}>
        {colored(n.children)}
      </span>
    ) : (
      n.type === "text" && n.value
    ),
  );

export function CopyButton({ text, label, onError }: { text: string; label?: string; onError: (e: unknown) => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button type="button" aria-label={copied ? undefined : label} onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true)).catch(onError)}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

// memo: while an answer is being written, only its last block is coloured again at every update
const Code = memo(({ code, lang, onError }: { code: string; lang: string; onError: (e: unknown) => void }) => (
  <div className="code">
    {/* the message box keeps the caret */}
    <div className="code-head" onMouseDown={(e) => e.preventDefault()}>
      <span>{lang}</span>
      <CopyButton text={code} label={lang ? `Copy ${lang} code` : "Copy code"} onError={onError} />
    </div>
    <pre>
      {/* without a language it stays plain: a guess is often wrong for a few lines, and changes as more are written */}
      <code>{lowlight.registered(lang) ? colored(lowlight.highlight(lang, code).children) : code}</code>
    </pre>
  </div>
));

// memo: while an answer is being written, the ones before it must not be parsed again at every update
export const Answer = memo(({ text, onError }: { text: string; onError: (e: unknown) => void }) => {
  // the same functions at every update, or React would build each block anew and lose its "Copied"
  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) => (
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault();
            if (href) openUrl(href).catch(onError);
          }}
        >
          {children}
        </a>
      ),
      pre: ({ children }) => {
        const { className = "", children: code = "" } = (children as ReactElement<{ className?: string; children?: string }>).props;
        return <Code code={code.replace(/\n$/, "")} lang={className.replace("language-", "")} onError={onError} />;
      },
    }),
    [onError],
  );
  return (
    <Markdown remarkPlugins={[remarkGfm]} components={components}>
      {text}
    </Markdown>
  );
});
