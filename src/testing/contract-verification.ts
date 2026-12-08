import { posix, win32 } from 'node:path';
import { contractAction, type DefinedFormContract } from '../form/contract.ts';
import { contractProjectionFile } from '../form/contract-projection.ts';
import { browserEvidenceLocation } from './browser-pair-report.ts';
import { uniqueBrowserEvidenceId } from './browser-report.ts';
import { MAX_SUBMISSION_SCENARIOS } from './submission-report.ts';

interface ContractVerificationOptions {
  readonly source: string;
  readonly baseline: string;
  readonly outDir: string;
  readonly scenarios: readonly Readonly<{ id: string; actionId: string; location: string }>[];
}

function path(value: string, option: string) {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n\0]/.test(value)) throw new TypeError(`${option} must be a non-empty path`);
  return value;
}

/** Derive the capture selection and the generation/comparison dependencies from one form contract. */
export function defineContractBrowserVerification(contract: DefinedFormContract, options: ContractVerificationOptions) {
  const source = path(options.source, 'source');
  const baseline = path(options.baseline, 'baseline');
  const outDir = path(options.outDir, 'outDir');
  if ([source, baseline, outDir].some(value => posix.isAbsolute(value) || win32.parse(value).root !== '' || value.includes('\\'))) throw new TypeError('contract paths must be relative and use forward slashes');
  const actions = Object.values(contract.actions);
  if (options.scenarios.length < 1 || options.scenarios.length > MAX_SUBMISSION_SCENARIOS) throw new TypeError('invalid browser scenario count');
  const ids = new Set<string>();
  const scenarios = options.scenarios.map(({ id, actionId, location }, index) => {
    const action = contractAction(contract, actionId);
    const prefix = `pair-${index + 1}`;
    const captureIds = Object.freeze({ nativeInitialStateId: `${prefix}-native`, nativeInvalidStateId: `${prefix}-invalid`,
      enhancedInitialStateId: `${prefix}-enhanced`, enhancedDomStateId: `${prefix}-dom`,
    });
    return Object.freeze({ id: uniqueBrowserEvidenceId(id, ids, 'browser scenario ID'), formId: action.formId,
      action: Object.freeze({ id: actionId, path: action.wire.path }), location: browserEvidenceLocation(location), captureIds,
    });
  });
  if (actions.some(action => !scenarios.some(({ action: selected }) => selected.id === action.actionId))) throw new TypeError('each contract action requires a browser scenario');
  const states = scenarios.flatMap(({ captureIds }) => Object.values(captureIds));
  const comparisons = actions.map(({ actionId }, index) => ({ id: `action-${index + 1}`, before: baseline, after: source, actionId, profile: 'v3' as const, failOn: 'any-risk' as const }));
  return Object.freeze({ scenarios: Object.freeze(scenarios), inputs: Object.freeze(actions.map(({ actionId }) => ({ kind: 'form-projection' as const, path: posix.join(outDir, contractProjectionFile(actionId)) }))),
    config({ root, doctorConfig, browserReport }: { root?: string; doctorConfig: string; browserReport: string }) {
      return { format: 'typehtml-verify/4' as const, ...(root === undefined ? {} : { root }),
        generation: [{ id: 'form', source, outDir }], comparisons: comparisons.map(comparison => ({ ...comparison })),
        doctor: { config: path(doctorConfig, 'doctor config'), states: [...states] },
        contracts: comparisons.map(({ id, actionId }) => ({ generation: 'form', comparison: id,
          actions: states.map(stateId => ({ stateId, formId: contract.definition.formId, actionId })),
        })),
        browserEvidence: { path: path(browserReport, 'browser report'), profile: 'v4' as const,
          required: scenarios.map(({ id, formId, action, location, captureIds }) => ({ id, formId, actionId: action.id, location, ...captureIds })),
        },
      };
    },
  });
}
