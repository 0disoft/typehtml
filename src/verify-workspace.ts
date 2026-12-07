import { realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { sourceSha256 } from './contract/behavior.ts';
import { decodeStrictJson, readBoundedJsonBytes } from './contract/strict-json.ts';
import { withinRoot } from './doctor/config.ts';
import { parseVerifyWorkspaceConfig } from './verify-config.ts';
import { aggregateVerifyExit, type ExitCode, verifyProject, verifyStatuses } from './verify.ts';

type ProjectResult = { id: string; root: string } & (
  { exitCode: ExitCode; report: Awaited<ReturnType<typeof verifyProject>> } | { exitCode: 2; error: string }
);
type ConfigInput = { path: string; sha256?: string };

function report(exitCode: ExitCode, config: ConfigInput, projects: ProjectResult[], error?: string) {
  return { format: 'typehtml-verify-workspace-report/1' as const, status: verifyStatuses[exitCode], exitCode, config, projects,
    ...(error === undefined ? {} : { error }) };
}

export type VerifyWorkspaceReport = ReturnType<typeof report>;

export function verifyWorkspaceUsageError() {
  return report(2, { path: '<cli>' }, [], 'usage: typehtml verify --workspace <file>');
}

export async function verifyWorkspace(configPath: string) {
  const config: ConfigInput = { path: resolve(configPath) };
  try {
    config.path = await realpath(config.path);
    const bytes = await readBoundedJsonBytes(config.path);
    config.sha256 = sourceSha256(bytes);
    const { projects, concurrency } = parseVerifyWorkspaceConfig(decodeStrictJson(bytes));
    const workspaceRoot = dirname(config.path);
    const results: ProjectResult[] = new Array(projects.length);
    let pending = 0;
    async function worker() {
      while (pending < projects.length) {
        const index = pending++;
        const project = projects[index]!;
        let root = resolve(workspaceRoot, project.root);
        try {
          const contained = withinRoot(workspaceRoot, root, 'the workspace root');
          root = withinRoot(workspaceRoot, await realpath(contained), 'the workspace root');
          const result = await verifyProject(resolve(root, project.config), root);
          results[index] = { id: project.id, root, exitCode: result.exitCode, report: result };
        } catch (error) {
          results[index] = { id: project.id, root, exitCode: 2, error: error instanceof Error ? error.message : 'project verification failed' };
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, projects.length) }, worker));
    return report(aggregateVerifyExit(results.map(({ exitCode }) => exitCode)), config, results);
  } catch (error) {
    return report(2, config, [], error instanceof Error ? error.message : 'workspace verification failed');
  }
}
