// @lifecycle test - Newline JSON-RPC against one hermetic built STDIO server.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildServerEnv } from './child-env.js';
import { MODERN_META_KEYS, MODERN_PROTOCOL_VERSION } from './http-mcp-client.js';

const SERVER_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export interface ToolReply {
  content?: Array<{ text?: string }>;
  isError?: boolean;
}

// A single process/connection owns all STDIO calls. Only one request is sent at a time.
export function stdioClient(env: Record<string, string>) {
  const proc = spawn(
    process.execPath,
    [path.join(SERVER_ROOT, 'dist/index.js'), '--transport=stdio', '--client=codex', '--quiet'],
    { cwd: SERVER_ROOT, env: buildServerEnv(env), stdio: ['pipe', 'pipe', 'pipe'] }
  );
  let id = 0,
    buffer = '',
    stderr = '';
  const pending = new Map<
    number,
    {
      resolve: (reply: ToolReply) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-3000);
  });
  proc.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      let message: { id?: number; result?: ToolReply; error?: { message: string } };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined) continue;
      const waiting = pending.get(message.id);
      if (waiting === undefined) continue;
      clearTimeout(waiting.timer);
      pending.delete(message.id);
      if (message.error !== undefined) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result ?? {});
    }
  });
  const rejectPending = (error: Error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  proc.on('error', rejectPending);
  proc.on('exit', (code) => rejectPending(new Error(`STDIO exited ${code}: ${stderr}`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const requestId = ++id;
    const reply = await new Promise<ToolReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`STDIO request ${requestId} timed out: ${stderr}`));
      }, 45000);
      pending.set(requestId, { resolve, reject, timer });
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              [MODERN_META_KEYS.clientInfo]: { name: 'codex-cli', version: 'parity-test' },
              [MODERN_META_KEYS.clientCapabilities]: {},
              [MODERN_META_KEYS.protocolVersion]: MODERN_PROTOCOL_VERSION,
            },
          },
        }) + '\n'
      );
    });
    return reply;
  };
  return { proc, call };
}
