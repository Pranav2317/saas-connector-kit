import type { CastType, ConnectorSpec, StreamSpec } from "../spec/schema.js";
import type { StreamSchema } from "../engine/schema.js";
import type { DriftDiff } from "./detector.js";
import type { PatchOperation } from "./patch.js";

export interface PatchRequest {
  spec: ConnectorSpec;
  stream: StreamSpec;
  baseline: StreamSchema;
  observed: StreamSchema;
  diff: DriftDiff;
}

/**
 * Anything that can propose a spec patch for a drift event. Output is typed `unknown`
 * on purpose: callers must validate it (zod + dry-run apply) before storing it, and a
 * human must approve it before it is applied.
 */
export interface PatchProvider {
  readonly name: string;
  propose(req: PatchRequest): Promise<unknown>;
}

const CASTABLE = new Set(["string", "number", "integer", "boolean"]);

/** Deterministic rule-based proposer. The default: no network, no keys, same input -> same output. */
export class MockPatchProvider implements PatchProvider {
  readonly name = "mock";

  async propose({ stream, diff }: PatchRequest): Promise<unknown> {
    const operations: PatchOperation[] = [];
    const notes: string[] = [];
    const unresolved: string[] = [];
    const renamedFrom = new Set<string>();

    for (const c of diff.renameCandidates) {
      if (c.confidence < 0.6) continue;
      operations.push({ op: "map_field", stream: stream.name, from: c.to, to: c.from });
      renamedFrom.add(c.from);
      notes.push(`"${c.from}" appears renamed to "${c.to}" (${c.evidence} evidence, confidence ${c.confidence}); keep loading it into "${c.from}".`);
    }
    for (const t of diff.typeChanged) {
      if (CASTABLE.has(t.from)) {
        operations.push({ op: "cast_field", stream: stream.name, field: t.field, to: t.from as CastType });
        notes.push(`"${t.field}" changed type ${t.from} -> ${t.to}; cast back to ${t.from} to keep the column stable.`);
      } else {
        unresolved.push(`"${t.field}" changed type ${t.from} -> ${t.to} and cannot be cast automatically.`);
      }
    }
    for (const r of diff.removed) {
      if (!renamedFrom.has(r.field)) unresolved.push(`"${r.field}" is no longer returned by the source; its column will stop receiving values.`);
    }
    const additions = diff.added.filter((a) => !operations.some((o) => o.op === "map_field" && o.from === a.field));
    if (additions.length) notes.push(`New fields will be added as columns: ${additions.map((a) => a.field).join(", ")}.`);

    return {
      summary: notes.length ? notes.join(" ") : "No automatic fix available.",
      operations,
      unresolved,
    };
  }
}

/**
 * Optional real provider for any OpenAI-compatible chat-completions endpoint.
 * Only used when LLM_PROVIDER=openai; never required for tests or the demo.
 */
export class OpenAiCompatiblePatchProvider implements PatchProvider {
  readonly name = "openai-compatible";

  constructor(
    private readonly opts: { baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch },
  ) {}

  async propose(req: PatchRequest): Promise<unknown> {
    const system = [
      "You maintain declarative data connectors. A source API changed shape.",
      "Propose the smallest spec patch that keeps existing warehouse columns populated.",
      'Respond with JSON only: {"summary": string, "operations": Op[], "unresolved": string[]}.',
      'Op is {"op":"map_field","stream":s,"from":newSourceField,"to":existingColumn}',
      'or {"op":"cast_field","stream":s,"field":f,"to":"string"|"number"|"integer"|"boolean"}.',
      "Do not invent fields that are not in the diff.",
    ].join("\n");
    const user = JSON.stringify({
      stream: req.stream.name,
      currentFieldMap: req.stream.fieldMap,
      baselineSchema: req.baseline,
      observedSchema: req.observed,
      diff: req.diff,
    });
    const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: this.opts.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`LLM provider returned HTTP ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const content = body.choices?.[0]?.message?.content;
    if (!content) throw new Error("LLM provider returned no content");
    return JSON.parse(content) as unknown;
  }
}

export function patchProviderFromEnv(env: NodeJS.ProcessEnv = process.env): PatchProvider {
  if (env.LLM_PROVIDER === "openai") {
    if (!env.LLM_API_KEY) throw new Error("LLM_PROVIDER=openai requires LLM_API_KEY");
    return new OpenAiCompatiblePatchProvider({
      baseUrl: env.LLM_BASE_URL ?? "https://api.openai.com/v1",
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL ?? "gpt-4o-mini",
    });
  }
  return new MockPatchProvider();
}
