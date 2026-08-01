import type { CapturedMessage, NodeKind } from "../types.js";

/** One user turn plus the assistant replies that answered it. */
export interface Exchange {
  user: CapturedMessage;
  assistant: CapturedMessage[];
}

export function toExchanges(messages: CapturedMessage[]): Exchange[] {
  const out: Exchange[] = [];
  let cur: Exchange | null = null;
  for (const m of messages) {
    if (m.role === "user") {
      if (cur) out.push(cur);
      cur = { user: m, assistant: [] };
    } else if (cur) {
      cur.assistant.push(m);
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Last non-empty assistant turn — usually where the conclusion lives. */
function assistantConclusion(ex: Exchange): string {
  for (let i = ex.assistant.length - 1; i >= 0; i--) {
    const t = ex.assistant[i].text.trim();
    if (t) return t;
  }
  return "";
}

/**
 * Classify an exchange by scoping signals to user intent + assistant
 * conclusion — not the entire chat blob (avoids tagging "failed test"
 * chatter as failed_attempt).
 */
export function classifyExchange(ex: Exchange): NodeKind {
  const user = ex.user.text.toLowerCase();
  const conclusion = assistantConclusion(ex).toLowerCase();
  const intent = `${user}\n${conclusion}`;

  // Strong failure / revert signals — prefer user asking to undo, or
  // assistant explicitly confirming a revert/abandon.
  const userFailed =
    /\b(revert(ed)?|undo|roll\s*back|abandon|that didn'?t work|doesn'?t work|did not work|this broke)\b/.test(
      user
    );
  const assistantFailed =
    /\b(revert(ed)?|rolled back|abandon(ed|ing)?|didn'?t work|doesn'?t work)\b/.test(
      conclusion
    );
  if (userFailed || assistantFailed) return "failed_attempt";

  // Decision signals in user intent or assistant conclusion.
  if (
    /\b(decid(e|ed|ing)|decision|let'?s go with|we'?ll use|switch(ing)? to|instead of|chose|choosing|going with)\b/.test(
      intent
    )
  ) {
    return "decision";
  }

  return "change";
}

/** True when heuristics are weak and an LLM pass may help. */
export function isAmbiguousExchange(ex: Exchange): boolean {
  const user = ex.user.text.toLowerCase();
  const conclusion = assistantConclusion(ex).toLowerCase();
  const blob = `${user}\n${conclusion}`;
  const softFail = /\b(fail(ed|ing)?|broke|broken|error|bug|issue|wrong)\b/.test(blob);
  const softDecide = /\b(prefer|maybe|should we|option|approach|consider)\b/.test(blob);
  return softFail || softDecide;
}

export async function classifyExchangeMaybeLlm(
  ex: Exchange,
  opts: { useLlm?: boolean } = {}
): Promise<NodeKind> {
  const heuristic = classifyExchange(ex);
  if (!opts.useLlm || !process.env.ANTHROPIC_API_KEY) return heuristic;
  if (!isAmbiguousExchange(ex) || heuristic !== "change") return heuristic;

  try {
    const Anthropic = (await import("@anthropic-ai/sdk")).default;
    const client = new Anthropic();
    const model = process.env.LORE_MODEL ?? "claude-opus-4-8";
    const user = ex.user.text.slice(0, 1500);
    const conclusion = assistantConclusion(ex).slice(0, 1500);
    const msg = await client.messages.create({
      model,
      max_tokens: 32,
      messages: [
        {
          role: "user",
          content: `Classify this AI coding exchange as exactly one of: change, decision, failed_attempt.
Reply with only the label.

User: ${user}

Assistant conclusion: ${conclusion}`,
        },
      ],
    });
    const text = msg.content
      .filter((b) => b.type === "text")
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim()
      .toLowerCase();
    if (text.includes("failed_attempt")) return "failed_attempt";
    if (text.includes("decision")) return "decision";
    if (text.includes("change")) return "change";
  } catch {
    /* fall through to heuristic */
  }
  return heuristic;
}
