"use client";

// ============================================================
// Confairo Chatbot — Message Bubble
// User vs AI message bubbles with Markdown support + copy
// ============================================================
import { useState, useMemo } from "react";
import Image from "next/image";
import { Copy, Check, ExternalLink, ThumbsUp, ThumbsDown } from "lucide-react";
import type { ChatMessage } from "@/lib/chatbot/types";

// Lightweight markdown → HTML (avoids heavy deps)
function parseMarkdown(text: string): string {
  return text
    // Bold
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    // Italic
    .replace(/\*(.+?)\*/g, "<em>$1</em>")
    // Inline code
    .replace(/`([^`]+)`/g, '<code class="chatbot-code-inline">$1</code>')
    // Headers h3
    .replace(/^### (.+)$/gm, '<h3 class="chatbot-h3">$1</h3>')
    // Headers h2
    .replace(/^## (.+)$/gm, '<h2 class="chatbot-h2">$1</h2>')
    // Ordered list items
    .replace(/^\d+\. (.+)$/gm, '<li class="chatbot-li-num">$1</li>')
    // Unordered list items
    .replace(/^[-*] (.+)$/gm, '<li class="chatbot-li">$1</li>')
    // Wrap consecutive <li> elements in <ul>
    .replace(/(<li[^>]*>.*<\/li>\n?)+/g, (match) => `<ul class="chatbot-ul">${match}</ul>`)
    // Line breaks
    .replace(/\n\n/g, '<br class="chatbot-br" />')
    .replace(/\n/g, "<br />");
}

interface MessageBubbleProps {
  message: ChatMessage;
  onFeedback?: (messageId: string, queryLogId: string, feedback: -1 | 1) => void;
}

function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function MessageBubble({ message, onFeedback }: MessageBubbleProps) {
  const isUser = message.role === "user";
  const [copied, setCopied] = useState(false);
  const html = useMemo(() => (!isUser ? parseMarkdown(message.content) : ""), [message.content, isUser]);

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  if (isUser) {
    return (
      <div className="flex justify-end px-4 py-1 group">
        <div className="flex flex-col items-end gap-1 max-w-[80%]">
          <div className="
            rounded-2xl rounded-br-sm
            bg-primary text-primary-foreground
            px-4 py-2.5 text-sm leading-relaxed
            shadow-sm
          ">
            {message.content}
          </div>
          <span className="text-[10px] text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity">
            {formatTime(message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  // Assistant bubble
  return (
    <div className="flex items-start gap-2.5 px-4 py-1 group">
      {/* Avatar */}
      <div className="
        shrink-0 h-7 w-7 rounded-full
        bg-card border border-border
        flex items-center justify-center
        shadow-sm mt-0.5 p-1 overflow-hidden
      ">
        <Image
          src="/logos/Transparent_Symbol.png"
          alt=""
          width={20}
          height={20}
          className="h-4 w-4 object-contain"
        />
      </div>

      <div className="flex flex-col gap-1 max-w-[85%]">
        <div className="
          rounded-2xl rounded-bl-sm
          bg-muted
          px-4 py-3 text-sm leading-relaxed
          text-foreground
          shadow-sm
        ">
          {message.isStreaming ? (
            <span>
              <span dangerouslySetInnerHTML={{ __html: html || parseMarkdown(message.content) }} />
              <span className="chatbot-cursor inline-block ml-0.5 h-4 w-0.5 bg-primary align-middle" />
            </span>
          ) : (
            <div
              className="chatbot-prose"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
        </div>

        {/* Source Citations */}
        {!message.isStreaming && message.citations && message.citations.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {message.citations.map((cite) => {
              const tooltip = `${cite.title} (${cite.sourceType}) — RRF: ${cite.rrfScore}, Vector: ${cite.vectorScore}, Keyword: ${cite.keywordScore}`;
              const chipClass =
                "inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors max-w-[200px]";

              return cite.url ? (
                <a
                  key={`${cite.documentId}-${cite.index}`}
                  href={cite.url}
                  target={cite.url.startsWith("http") ? "_blank" : undefined}
                  rel={cite.url.startsWith("http") ? "noopener noreferrer" : undefined}
                  title={tooltip}
                  className={`${chipClass} hover:border-primary hover:text-primary`}
                >
                  <span className="font-semibold text-primary">[{cite.index}]</span>
                  <span className="truncate">{cite.title}</span>
                  <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                </a>
              ) : (
                <span
                  key={`${cite.documentId}-${cite.index}`}
                  title={tooltip}
                  className={chipClass}
                >
                  <span className="font-semibold text-primary">[{cite.index}]</span>
                  <span className="truncate">{cite.title}</span>
                </span>
              );
            })}
          </div>
        )}

        {/* Bottom row: time + copy + feedback (always visible once complete) */}
        <div className="flex items-center gap-2 pt-0.5">
          <span className="text-[10px] text-muted-foreground">
            {formatTime(message.createdAt)}
          </span>
          {!message.isStreaming && message.content && (
            <button
              onClick={handleCopy}
              className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors"
              aria-label="Copy message"
            >
              {copied ? (
                <><Check className="h-3 w-3" /> Copied</>
              ) : (
                <><Copy className="h-3 w-3" /> Copy</>
              )}
            </button>
          )}
          {!message.isStreaming && message.queryLogId && onFeedback && (
            <div className="flex items-center gap-1 ml-1">
              <button
                type="button"
                onClick={() => onFeedback(message.id, message.queryLogId!, 1)}
                className={`cursor-pointer p-0.5 rounded transition-colors ${
                  message.feedback === 1
                    ? "text-emerald-600"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                aria-label="Helpful response"
                title="Helpful"
              >
                <ThumbsUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => onFeedback(message.id, message.queryLogId!, -1)}
                className={`cursor-pointer p-0.5 rounded transition-colors ${
                  message.feedback === -1
                    ? "text-destructive"
                    : "text-muted-foreground hover:text-foreground"
                }`}
                aria-label="Unhelpful response"
                title="Not helpful"
              >
                <ThumbsDown className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
