const ALLOWED_OBJECTIVE_TAGS = new Set([
  "mark",
  "strong",
  "b",
  "em",
  "i",
  "p",
  "ul",
  "ol",
  "li",
  "br",
  "span",
]);

const DROP_CONTENT_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "noscript",
  "template",
  "svg",
  "math",
]);

function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function appendSanitizedNode(node: Node, target: Node, doc: Document): void {
  if (node.nodeType === Node.TEXT_NODE) {
    const value = node.textContent ?? "";
    if (value) target.appendChild(doc.createTextNode(value));
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;

  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (DROP_CONTENT_TAGS.has(tag)) return;

  if (ALLOWED_OBJECTIVE_TAGS.has(tag)) {
    const clean = doc.createElement(tag);
    if (tag !== "br") {
      for (const child of Array.from(element.childNodes)) {
        appendSanitizedNode(child, clean, doc);
      }
    }
    target.appendChild(clean);
    return;
  }

  for (const child of Array.from(element.childNodes)) {
    appendSanitizedNode(child, target, doc);
  }
}

/**
 * Strictly sanitize LLM-generated media objective HTML using DOMParser and a small
 * attribute-free tag allowlist. Legacy plain text is safely wrapped in `<p>`.
 */
export function sanitizeObjectiveHtml(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (typeof DOMParser === "undefined") {
    return `<p>${escapeHtmlText(trimmed)}</p>`;
  }

  const parsed = new DOMParser().parseFromString(trimmed, "text/html");
  const hasAllowedOrStructuredElement = Array.from(parsed.body.querySelectorAll("*")).some((el) =>
    ALLOWED_OBJECTIVE_TAGS.has(el.tagName.toLowerCase()),
  );

  if (!hasAllowedOrStructuredElement) {
    const plain = (parsed.body.textContent ?? trimmed).trim();
    return plain ? `<p>${escapeHtmlText(plain)}</p>` : "";
  }

  const outDoc = document.implementation.createHTMLDocument("");
  const container = outDoc.createElement("div");
  for (const child of Array.from(parsed.body.childNodes)) {
    appendSanitizedNode(child, container, outDoc);
  }
  return container.innerHTML;
}
