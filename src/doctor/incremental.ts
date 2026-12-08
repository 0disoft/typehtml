import { sourceSha256 } from '../contract/behavior.ts';
import { projectionKey } from '../form/contract-projection.ts';
import type { AnalysisCost } from './budget.ts';
import type { Collector, CollectorEvent } from './collector.ts';
import { ActivationEvidence, type BindingEvidence } from './evidence.ts';
import type { DoctorBindingConfig, DoctorProjection, LoadedDoctorConfig, SubmissionFact } from './types.ts';

export const DOCTOR_RECONCILE_MS = 30_000;
const MAX_BINDING_BYTES = 256 * 1024;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
type Event = CollectorEvent | { kind: 'action'; actionId: string; index: number };
type BindingWork = {
  events: Event[];
  submissions: SubmissionFact[];
  finished: boolean;
  cost: AnalysisCost;
};

export class BindingTrace {
  private readonly events: Event[] = [];
  private bytes = 0;
  private overflowed = false;

  constructor(private readonly firstSubmission: number) {}

  action(actionId: string, submission: number): void {
    this.add({ kind: 'action', actionId, index: submission - this.firstSubmission });
  }

  add(event: Event): void {
    if (this.overflowed) return;
    this.bytes += Buffer.byteLength(JSON.stringify(event));
    if (this.bytes > MAX_BINDING_BYTES || this.events.length >= 1_024) {
      this.overflowed = true;
      this.events.length = 0;
      return;
    }
    this.events.push(event);
  }

  result(submissions: SubmissionFact[], finished: boolean, cost: AnalysisCost) {
    const bytes = this.bytes + cost.bytes;
    if (this.overflowed || bytes > MAX_BINDING_BYTES) return;
    // Cache storage is isolated from findings and submissions handed to host callbacks.
    return { work: structuredClone<BindingWork>({ events: this.events, submissions, finished, cost }), bytes };
  }
}

export function replayBinding(work: BindingWork, collector: Collector, submissions: SubmissionFact[], evidence?: BindingEvidence): void {
  const start = submissions.length;
  const owned = structuredClone(work);
  submissions.push(...owned.submissions);
  let observation: ActivationEvidence | undefined;
  for (const event of owned.events) {
    switch (event.kind) {
      case 'scope': collector.scope(event.required, event.activation, event.target); break;
      case 'finding': collector.add(event.finding); break;
      case 'coverage': collector.cover(event.row); break;
      case 'observe':
        observation = new ActivationEvidence();
        collector.observe(observation);
        break;
      case 'unobserve': collector.observe(); break;
      case 'action': evidence!.add(event.actionId, observation!.complete(start + event.index)); break;
    }
  }
  if (evidence !== undefined) evidence.finished = owned.finished;
}

export class IncrementalBindings {
  private config?: string;
  private readonly bindings = new Map<string, { work: BindingWork; bytes: number }>();
  private projectionIds = new WeakMap<DoctorProjection, number>();
  private nextId = 0;
  private bytes = 0;

  configure(loaded: LoadedDoctorConfig): void {
    const config = JSON.stringify([loaded.baseDir, loaded.config]);
    if (this.config !== config) this.clear();
    this.config = config;
  }

  clear(): void {
    this.config = undefined;
    this.bindings.clear();
    this.projectionIds = new WeakMap();
    this.nextId = 0;
    this.bytes = 0;
  }

  key(loaded: LoadedDoctorConfig, document: number, binding: number, hash: string, config: DoctorBindingConfig): string {
    const dependencies = [config.actionId, ...config.additionalActionIds ?? []].map((id) => {
      const canonicalKey = projectionKey(config.formId, id);
      const key = loaded.formChecks.has(canonicalKey) ? canonicalKey : id;
      const projection = loaded.formChecks.get(key);
      if (projection === undefined) return null;
      let identity = this.projectionIds.get(projection);
      if (identity === undefined) {
        identity = ++this.nextId;
        this.projectionIds.set(projection, identity);
      }
      // The projection object represents the exact reread projection digest.
      // Its authoritative source is reread and verified before this lookup.
      const issue = loaded.sourceIssues.get(key);
      return [identity, issue === undefined || issue.length <= 128 ? issue ?? null : { sha256: sourceSha256(Buffer.from(issue)) }];
    });
    return JSON.stringify([document, binding, hash, dependencies]);
  }

  get(key: string): BindingWork | undefined {
    const entry = this.bindings.get(key);
    if (entry === undefined) return;
    this.bindings.delete(key);
    this.bindings.set(key, entry);
    return entry.work;
  }

  remember(key: string, entry: NonNullable<ReturnType<BindingTrace['result']>>): void {
    if (this.bindings.has(key)) return;
    while (this.bindings.size >= 1_024 || this.bytes + entry.bytes > MAX_SESSION_BYTES) {
      const oldest = this.bindings.keys().next().value!;
      this.bytes -= this.bindings.get(oldest)!.bytes;
      this.bindings.delete(oldest);
    }
    this.bindings.set(key, entry);
    this.bytes += entry.bytes;
  }
}
