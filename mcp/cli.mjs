import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { startServer } from './server.mjs';

const args = process.argv.slice(2);
const options = { port: 5678, host: '127.0.0.1', transport: 'stdio' };
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--port') options.port = Number(args[++i]);
  else if (arg === '--http') options.transport = 'http';
  else if (arg === '--readonly') options.readonly = true;
  else if (arg === '--ephemeral-token') options.ephemeralToken = true;
  else throw new Error(`Unknown argument: ${arg}`);
}
if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
  throw new Error('--port must be between 1 and 65535');
}
if (process.env.AUTOMATION_SCRIPT_MCP_TOKEN) options.token = process.env.AUTOMATION_SCRIPT_MCP_TOKEN;
else if (!options.ephemeralToken) options.token = persistentToken();
delete options.ephemeralToken;

/**
 * Keeps one token across restarts, so an extension that remembers this server
 * (its "connect automatically" setting) reconnects without a new connect link.
 * Readable by the current user only.
 */
function persistentToken() {
  const file = process.env.AUTOMATION_SCRIPT_MCP_TOKEN_FILE || join(homedir(), '.automation-script', 'mcp-token');
  try {
    const saved = readFileSync(file, 'utf8').trim();
    if (/^[\w-]{16,256}$/.test(saved)) return saved;
  } catch { /* none saved yet */ }
  const token = randomBytes(32).toString('base64url');
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${token}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch (e) {
    console.error(`Could not save the MCP token to ${file}: ${e.message}`);
  }
  return token;
}
const service = await startServer(options);
// A managed deployment provisions the extension itself and must not log the token.
if (process.env.AUTOMATION_SCRIPT_MCP_QUIET !== '1') console.error(`Authorize the extension using this private URL:\n${service.connectUrl}`);
else console.error(`Automation Script MCP listening on 127.0.0.1:${options.port}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  await service.close();
  process.exit(0);
});
