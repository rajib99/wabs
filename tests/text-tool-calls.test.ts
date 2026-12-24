import { describe, expect, it } from "vitest";
import { hasToolMarkup, recoverTextToolCalls, stripToolMarkup } from "@/lib/ai/text-tool-calls";
import { TOOL_DEFINITIONS } from "@/lib/conversation/tools";

const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
const recover = (content: string) => recoverTextToolCalls({ content, toolCalls: [], usage }, TOOL_DEFINITIONS);
const ID = "23615596-e5fd-4bbb-bcd2-694b29607f5a";

describe("tool calls written as text", () => {
  it("the reply seen in a real chat becomes the call it meant, with nothing left to show", () => {
    const leaked = `\n<invoke name="respond_to_match">\n<parameter name="match_id">${ID}</parameter>\n<parameter name="action">see_details</parameter>\n</invoke>\n`;
    expect(recover(leaked)).toEqual({ content: null, toolCalls: [{ id: "text-call-0", name: "respond_to_match", arguments: JSON.stringify({ match_id: ID, action: "see_details" }) }], usage });
  });
  it("DeepSeek's DSML form, inside function_calls, with words around it and several calls", () => {
    const r = recover(`দেখাচ্ছি।\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="save_answer">\n<｜DSML｜parameter name="question_key" string="true">age</｜DSML｜parameter>\n<｜DSML｜parameter name="value" string="false">28</｜DSML｜parameter>\n<｜DSML｜parameter name="confidence" string="false">0.95</｜DSML｜parameter>\n</｜DSML｜invoke>\n<｜DSML｜invoke name="get_next_question">\n</｜DSML｜invoke>\n</｜DSML｜function_calls>`);
    expect(r.content).toBe("দেখাচ্ছি।");
    expect(r.toolCalls.map((c) => [c.name, JSON.parse(c.arguments)])).toEqual([["save_answer", { question_key: "age", value: 28, confidence: 0.95 }], ["get_next_question", {}]]);
  });
  it("numbers follow the tool's declared types; the old token form is read too", () => {
    const typed = recover(`<invoke name="save_answer"><parameter name="question_key">height</parameter><parameter name="value">5.4</parameter><parameter name="confidence">0.9</parameter></invoke>`);
    expect(JSON.parse(typed.toolCalls[0]!.arguments)).toEqual({ question_key: "height", value: "5.4", confidence: 0.9 }); // value is free-form, so it stays text
    const tokens = recover(`<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>get_next_question\n\`\`\`json\n{}\n\`\`\`<｜tool▁call▁end｜><｜tool▁calls▁end｜>`);
    expect(tokens).toMatchObject({ content: null, toolCalls: [{ name: "get_next_question", arguments: "{}" }] });
  });
  it("leaves ordinary replies and real tool calls alone", () => {
    const plain = { content: "আপনার বয়স কত? <৩০ হলে বলুন", toolCalls: [], usage };
    expect(recoverTextToolCalls(plain, TOOL_DEFINITIONS)).toBe(plain);
    const real = { content: "<invoke name=\"x\"></invoke>", toolCalls: [{ id: "c1", name: "get_next_question", arguments: "{}" }], usage };
    expect(recoverTextToolCalls(real, TOOL_DEFINITIONS)).toBe(real);
    expect(hasToolMarkup("ভালো আছি")).toBe(false);
    expect(hasToolMarkup("a <parameter name=\"x\">")).toBe(true);
    expect([hasToolMarkup("<｜DSML｜invoke"), hasToolMarkup("<｜DSML｜invoke")]).toEqual([true, true]); // no state kept between checks
  });
  it("whatever is broken or cut off is removed before anyone sees it", () => {
    expect(stripToolMarkup(`ঠিক আছে।\n<invoke name="respond_to_match">\n<parameter name="match_id">${ID}`)).toBe("ঠিক আছে।");
    expect(stripToolMarkup("ধন্যবাদ </parameter></invoke></function_calls>")).toBe("ধন্যবাদ");
  });
});
