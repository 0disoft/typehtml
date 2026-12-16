import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { decodeStrictJson } from '../contract/strict-json.ts';
import { readLspFrames } from '../doctor/lsp-frames.ts';
import type { DoctorLspOutput } from '../doctor/lsp.ts';
import { defineForm, type Definition, hash } from './graph.ts';
import { inspectHtml, projectV2 } from './doctor.ts';
import { nodes } from './impact.ts';

export async function editorGraph(text: string) {
  const source = decodeStrictJson(text, { integerOnly: true });
  if (!source || typeof source !== 'object' || Array.isArray(source))
    throw new TypeError('expected contract or projection');
  if (source.format === 'typehtml-form/3') return defineForm(source as unknown as Definition);
  if (source.format !== 'typehtml-form-check/3') throw new TypeError('expected v2 projection');
  const projection = source as unknown as ReturnType<typeof projectV2>;
  const shared = Object.assign(
    Object.create(null),
    ...projection.actions.filter((item) => !item.action.fields).map((item) => item.fields),
  );
  const graph = await defineForm({
    format: 'typehtml-form/3',
    id: projection.formId,
    fields: Object.keys(shared).length ? shared : projection.actions[0]!.fields,
    actions: Object.fromEntries(projection.actions.map((e) => [e.id, e.action])),
  });
  if ((await hash(projectV2(graph).actions)) !== (await hash(projection.actions)))
    throw new TypeError('inconsistent projected actions');
  return graph;
}
type Message = {
  id?: number | string;
  method: string;
  params?: {
    textDocument?: { uri: string; text?: string; version?: number };
    contentChanges?: { text: string }[];
    position?: { line: number; character: number };
    context?: { diagnostics?: { code?: string }[] };
  };
};
export async function runV2Editor(path: string, input: AsyncIterable<string | Uint8Array>, output: DoctorLspOutput) {
  const send = async (payload: object) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...payload }));
    await new Promise<void>((resolve, reject) =>
      output.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\r\n\r\n'), body]), (e) =>
        e ? reject(e) : resolve(),
      ),
    );
  };
  const docs = new Map<string, string>();
  let source = await readFile(path, 'utf8'),
    graph = await editorGraph(source);
  let stopped = false;
  const publish = async (uri: string, text: string) => {
    const report = await inspectHtml(graph, text);
    const diagnostics = report.findings.map((f) => ({
      range: range(f.line - 1, f.column - 1),
      severity: 2,
      code: f.code,
      message: f.code,
      source: 'TypeHTML',
    }));
    for (const problem of report.problems)
      diagnostics.push({ range: range(0, 0), severity: 1, code: problem, message: problem, source: 'TypeHTML' });
    await send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } });
  };
  function range(line: number, character: number, n = 1) {
    return { start: { line, character }, end: { line, character: character + n } };
  }
  for await (const frame of readLspFrames(input)) {
    let message: Message;
    try {
      message = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(frame));
    } catch {
      await send({ id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!message || typeof message.method !== 'string') {
      await send({ id: null, error: { code: -32600, message: 'Invalid request' } });
      continue;
    }
    const { method, id, params } = message;
    const doc = params?.textDocument,
      uri = doc?.uri ?? '';
    if (method === 'exit') return;
    if (stopped) continue;
    let result: unknown = null;
    if (method === 'initialize')
      result = {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
          completionProvider: {},
          definitionProvider: true,
          codeActionProvider: true,
        },
      };
    else if (method === 'shutdown') stopped = true;
    else if (method === 'textDocument/didClose') {
      docs.delete(uri);
      await send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } });
    } else if (['textDocument/didOpen', 'textDocument/didSave', 'textDocument/didChange'].includes(method)) {
      const html =
        params?.contentChanges?.[0]?.text ?? (params as { text?: string })?.text ?? doc?.text ?? docs.get(uri);
      if (typeof html === 'string') {
        docs.set(uri, html);
        await publish(uri, html);
      }
    } else if (method === 'workspace/didChangeWatchedFiles') {
      try {
        const next = await readFile(path, 'utf8');
        graph = await editorGraph(next);
        source = next;
      } catch {
        await send({
          method: 'window/showMessage',
          params: { type: 2, message: 'Invalid TypeHTML contract. Using the last valid version.' },
        });
        continue;
      }
      for (const [key, html] of docs) await publish(key, html);
    } else if (
      method === 'textDocument/completion' ||
      method === 'textDocument/definition' ||
      method === 'textDocument/codeAction'
    ) {
      const names = new Set(Object.values(graph.plans).flatMap((plan) => [...nodes(plan.fields).keys()]));
      const lines = docs.get(uri)?.split('\n') ?? [],
        pos = params?.position;
      if (method === 'textDocument/completion')
        result = [...names].map((label) => ({ label, kind: 5, detail: 'TypeHTML field' }));
      if (method === 'textDocument/definition' && pos) {
        const match = [...(lines[pos.line] ?? '').matchAll(/\sname\s*=\s*["']([^"']+)["']/g)].find(
          (m) => m.index <= pos.character && pos.character <= m.index + m[0].length,
        );
        const key = match?.[1]?.replace(/\{[^}]+\}/g, '[]');
        if (key && names.has(key)) {
          const token = JSON.stringify(key.split('.').at(-1)!.replace('[]', ''));
          const hits = source.split('\n').flatMap((line, i) => {
            const at = line.indexOf(token);
            return at < 0 ? [] : [{ uri: pathToFileURL(path).href, range: range(i, at, token.length) }];
          });
          result = hits;
        }
      }
      if (method === 'textDocument/codeAction') {
        const actions = [];
        for (const d of params?.context?.diagnostics ?? []) {
          const bad = d.code?.startsWith('CONTROL:') ? d.code.slice(8) : '';
          const candidates = [...names].filter((n) => n.toLowerCase() === bad.toLowerCase());
          if (!bad || candidates.length !== 1 || bad === candidates[0]) continue;
          const edits = lines.flatMap((line, i) =>
            [...line.matchAll(/\sname=["']([^"']+)["']/g)]
              .filter((m) => m[1] === bad)
              .map((m) => ({ range: range(i, m.index + 7, bad.length), newText: candidates[0] })),
          );
          if (edits.length === 1)
            actions.push({ title: 'Use ' + candidates[0], kind: 'quickfix', edit: { changes: { [uri]: edits } } });
        }
        result = actions;
      }
    } else if (id !== undefined) {
      await send({ id, error: { code: -32601, message: 'Method not found' } });
      continue;
    }
    if (id !== undefined) await send({ id, result });
  }
}
