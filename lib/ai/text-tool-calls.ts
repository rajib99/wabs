import type { LLMResult, ToolDefinition } from "./types";

/**
 * DeepSeek now and then writes a tool call into its reply as text, in its own markup, instead of returning it as a
 * tool call. Sent as it is, the user would see something like `<invoke name="respond_to_match">…`. These turn such
 * text back into real tool calls, and make sure no markup is ever shown to anyone.
 */

// DeepSeek's markers: <｜DSML｜invoke …>, and the older <｜tool▁call▁begin｜>… tokens. Both bar styles.
const DSML = /[｜|]DSML[｜|]/g;
const TOKEN = /<[｜|]tool▁(?:calls?)▁(?:begin|end)[｜|]>|<[｜|]tool▁sep[｜|]>/;
const INVOKE = /<invoke\s+name="([\w-]+)"\s*>([\s\S]*?)<\/invoke>/g;
const PARAM = /<parameter\s+name="([\w-]+)"((?:\s+\w+="[^"]*")*)\s*>([\s\S]*?)<\/parameter>/g;
const TOKEN_CALL = /<[｜|]tool▁call▁begin[｜|]>\s*(?:function)?\s*<[｜|]tool▁sep[｜|]>\s*([\w-]+)\s*(?:```(?:json)?)?\s*(\{[\s\S]*?\})\s*(?:```)?\s*<[｜|]tool▁call▁end[｜|]>/g;
const LEFTOVER = /<\/?(?:function_calls|invoke|parameter|tool_call)\b[^>]*>|<[｜|]tool▁[^>]*[｜|]>/g;

export const hasToolMarkup = (text: string | null | undefined) =>
  !!text && (/[｜|]DSML[｜|]/.test(text) || TOKEN.test(text) || /<\/?(?:invoke|function_calls|parameter)\b/.test(text));

/** A parameter's text as the type its tool declares: numbers, true/false and lists are not strings. */
function coerce(raw: string, type: unknown, attrs: string): unknown {
  const v = raw.replace(/^\n|\n$/g, "");
  const parse = () => { try { return JSON.parse(v); } catch { return v; } };
  if (/\bstring="false"/.test(attrs)) return parse();
  if (type === "number" || type === "integer") return Number.isFinite(Number(v)) && v.trim() !== "" ? Number(v) : v;
  if (type === "boolean") return v.trim() === "true" ? true : v.trim() === "false" ? false : v;
  if (type === "array" || type === "object") return parse();
  return v;
}

/** Removes any tool markup that is left, with what is between an opening and a closing call. */
export function stripToolMarkup(text: string): string {
  return text.replace(DSML, "")
    .replace(/<function_calls>[\s\S]*?(<\/function_calls>|$)/g, "")
    .replace(/<invoke\b[\s\S]*?(<\/invoke>|$)/g, "")
    .replace(/<[｜|]tool▁calls?▁begin[｜|]>[\s\S]*?(<[｜|]tool▁calls?▁end[｜|]>|$)/g, "")
    .replace(LEFTOVER, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** A reply with tool calls written as text: the calls become real ones, and only the plain words stay as content. */
export function recoverTextToolCalls(result: LLMResult, tools: ToolDefinition[]): LLMResult {
  if (result.toolCalls.length || !hasToolMarkup(result.content)) return result;
  const text = result.content!.replace(DSML, "");
  const props = (name: string) => (tools.find((t) => t.function.name === name)?.function.parameters as { properties?: Record<string, { type?: unknown }> } | undefined)?.properties ?? {};
  const calls: LLMResult["toolCalls"] = [];
  for (const [, name, body] of text.matchAll(INVOKE)) {
    const args: Record<string, unknown> = {};
    for (const [, key, attrs, raw] of body!.matchAll(PARAM)) args[key!] = coerce(raw!, props(name!)[key!]?.type, attrs ?? "");
    calls.push({ id: `text-call-${calls.length}`, name: name!, arguments: JSON.stringify(args) });
  }
  for (const [, name, json] of text.matchAll(TOKEN_CALL)) calls.push({ id: `text-call-${calls.length}`, name: name!, arguments: json! });
  const words = stripToolMarkup(text);
  return { ...result, content: words || null, toolCalls: calls };
}
