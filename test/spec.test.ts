import { describe, expect, it } from "vitest";
import { githubSpec } from "../src/connectors/github.js";
import { mockBillingSpec } from "../src/connectors/mock-billing.js";
import { OpenAiCompatiblePatchProvider } from "../src/drift/llm.js";
import { parseSpec, resolveTemplate, SpecValidationError } from "../src/spec/schema.js";

describe("connector spec validation", () => {
  it("accepts the bundled specs and fills defaults", () => {
    const spec = parseSpec(mockBillingSpec);
    expect(spec.streams).toHaveLength(4);
    expect(spec.streams[0]!.fieldMap).toEqual({});
    expect(parseSpec(githubSpec).auth.type).toBe("none");
  });

  it("reports readable issues for invalid specs", () => {
    const bad = { ...mockBillingSpec, streams: [{ ...mockBillingSpec.streams[0]!, pagination: { type: "cursor" } }] };
    expect(() => parseSpec(bad)).toThrow(SpecValidationError);
    expect(() => parseSpec(bad)).toThrow(/streams\.0\.pagination\.nextCursorPath/);
  });

  it("rejects duplicate stream names and colliding field maps", () => {
    const s = mockBillingSpec.streams[0]!;
    expect(() => parseSpec({ ...mockBillingSpec, streams: [s, s] })).toThrow(/duplicate stream name/);
    expect(() =>
      parseSpec({ ...mockBillingSpec, streams: [{ ...s, fieldMap: { a: "email", b: "email" } }] }),
    ).toThrow(/same column/);
  });

  it("resolves config templates", () => {
    expect(resolveTemplate("{{config.baseUrl}}/x", { baseUrl: "http://h" })).toBe("http://h/x");
    expect(() => resolveTemplate("{{ config.missing }}", {})).toThrow(/missing/);
  });
});

describe("OpenAI-compatible patch provider", () => {
  it("sends the diff and returns the parsed JSON content (validation happens in the caller)", async () => {
    let sent: { model: string; messages: { content: string }[] } | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"summary":"x","operations":[],"unresolved":[]}' } }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const p = new OpenAiCompatiblePatchProvider({ baseUrl: "http://llm.test/v1", apiKey: "k", model: "m", fetchImpl });
    const spec = parseSpec(mockBillingSpec);
    const out = await p.propose({
      spec,
      stream: spec.streams[0]!,
      baseline: { email: "string" },
      observed: { email_address: "string" },
      diff: { added: [], removed: [], typeChanged: [], renameCandidates: [] },
    });
    expect(out).toEqual({ summary: "x", operations: [], unresolved: [] });
    expect(sent!.model).toBe("m");
    expect(sent!.messages[1]!.content).toContain("email_address");
  });
});
