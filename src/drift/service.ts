import type { ConnectorSpec, StreamSpec } from "../spec/schema.js";
import type { StreamSchema } from "../engine/schema.js";
import type { DriftEvent, MetadataStore } from "../store/metadata.js";
import { type DriftDiff, fingerprintOf, severityOf } from "./detector.js";
import type { PatchProvider } from "./llm.js";
import { applyPatch, patchedSchema, SpecPatchProposalSchema, type SpecPatchProposal } from "./patch.js";

export class DriftError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

/**
 * Records drift events and owns the review workflow:
 *   additive change  -> auto_applied (new columns are safe), baseline extended
 *   breaking change  -> pending_review with a validated patch proposal; a human approves or rejects
 */
export class DriftService {
  constructor(
    private readonly meta: MetadataStore,
    private readonly provider: PatchProvider,
  ) {}

  async record(args: {
    spec: ConnectorSpec;
    stream: StreamSpec;
    runId: number;
    baseline: StreamSchema;
    observed: StreamSchema;
    diff: DriftDiff;
  }): Promise<DriftEvent> {
    const { spec, stream, runId, baseline, observed, diff } = args;
    const severity = severityOf(diff);
    const fingerprint = fingerprintOf(diff);

    if (severity === "additive") {
      const id = this.meta.insertDrift({
        connectorId: spec.id, stream: stream.name, runId, severity, status: "auto_applied",
        fingerprint, diff, observedSchema: observed, proposal: null, proposalError: null,
      });
      this.meta.saveStreamState(spec.id, stream.name, { schema: { ...baseline, ...observed } });
      return this.meta.getDrift(id)!;
    }

    const open = this.meta.findOpenDrift(spec.id, stream.name, fingerprint);
    if (open) return open;

    let proposal: SpecPatchProposal | null = null;
    let proposalError: string | null = null;
    try {
      const raw = await this.provider.propose({ spec, stream, baseline, observed, diff });
      const parsed = SpecPatchProposalSchema.safeParse(raw);
      if (!parsed.success) throw new Error(`proposal failed validation: ${parsed.error.issues[0]?.message ?? "invalid"}`);
      applyPatch(spec, parsed.data); // dry run: reject proposals that do not produce a valid spec
      proposal = parsed.data;
    } catch (err) {
      proposalError = `${this.provider.name}: ${(err as Error).message}`;
    }

    const id = this.meta.insertDrift({
      connectorId: spec.id, stream: stream.name, runId, severity, status: "pending_review",
      fingerprint, diff, observedSchema: observed, proposal, proposalError,
    });
    return this.meta.getDrift(id)!;
  }

  /** Apply the proposed patch as a new spec version. Returns the new version number. */
  approve(eventId: number, approvedBy: string): { event: DriftEvent; specVersion: number } {
    const event = this.requirePending(eventId);
    if (!event.proposal) throw new DriftError("event has no valid proposal; reject it or fix the spec manually", 409);
    const latest = this.meta.latestSpec(event.connectorId);
    if (!latest) throw new DriftError(`unknown connector ${event.connectorId}`, 404);

    let next: ConnectorSpec;
    try {
      next = applyPatch(latest.spec, event.proposal);
    } catch (err) {
      throw new DriftError(`proposal no longer applies to spec v${latest.version}: ${(err as Error).message}`, 409);
    }
    const version = this.meta.saveSpecVersion(next, `drift event #${event.id} approved by ${approvedBy}`);
    // The new baseline is what the stream will emit under the patched spec.
    this.meta.saveStreamState(event.connectorId, event.stream, {
      schema: patchedSchema(event.observedSchema, event.proposal, event.stream),
    });
    this.meta.resolveDrift(event.id, "approved", approvedBy, version);
    return { event: this.meta.getDrift(event.id)!, specVersion: version };
  }

  /** Accept the source's new shape as-is (no spec change): the observed schema becomes the baseline. */
  reject(eventId: number, rejectedBy: string): DriftEvent {
    const event = this.requirePending(eventId);
    this.meta.saveStreamState(event.connectorId, event.stream, { schema: event.observedSchema });
    this.meta.resolveDrift(event.id, "rejected", rejectedBy, null);
    return this.meta.getDrift(event.id)!;
  }

  private requirePending(id: number): DriftEvent {
    const event = this.meta.getDrift(id);
    if (!event) throw new DriftError(`drift event ${id} not found`, 404);
    if (event.status !== "pending_review") throw new DriftError(`drift event ${id} is already ${event.status}`, 409);
    return event;
  }
}
