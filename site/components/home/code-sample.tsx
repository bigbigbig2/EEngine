"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { firstSceneCode } from "@/lib/content/systems";
import { dictionary } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/config";

export function CodeSample({ html, locale }: { html: string; locale: Locale }) {
  const copy = dictionary(locale).code;
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  async function copyCode() {
    try {
      await navigator.clipboard.writeText(firstSceneCode);
      setCopied(true);
      setFailed(false);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setFailed(true);
    }
  }
  return (
    <div className="code-panel">
      <div className="code-toolbar mono">
        <span>
          <i aria-hidden="true" />
          {copy.file}
        </span>
        <Button variant="ghost" size="small" onClick={copyCode}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? copy.copied : copy.copy}
        </Button>
      </div>
      <div
        className="highlighted-code"
        tabIndex={0}
        role="region"
        aria-label={copy.file}
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {failed && (
        <p role="status">
          {locale === "en"
            ? "Clipboard unavailable. Select the code to copy."
            : "剪贴板不可用，请选中代码复制。"}
        </p>
      )}
    </div>
  );
}
