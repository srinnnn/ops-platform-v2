import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packaged = new URL('./functions/', import.meta.url);
const functionsRoot = fileURLToPath(existsSync(new URL('p3/api.py', packaged))
  ? packaged : new URL('../../../functions/', import.meta.url));

const runner = `
import json, sys
sys.path.insert(0, sys.argv[1])
from p3.api import create_application
env = json.loads(sys.argv[2])
env["wsgi.input"] = sys.stdin.buffer
status = []
def start(line, headers):
    status.append(int(line.split()[0]))
body = b"".join(create_application(lambda *_: True)(env, start))
sys.stdout.buffer.write(str(status[0]).encode() + b"\\n" + body)
`;

function evaluate(environ, body) {
  const windows = process.platform === 'win32';
  const args = [...(windows ? ['-3'] : []), '-I', '-B', '-c', runner, functionsRoot, JSON.stringify(environ)];
  return new Promise((resolve, reject) => {
    const child = execFile(windows ? 'py' : 'python3', args,
      { windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try {
          const split = stdout.indexOf('\n');
          resolve({ status: Number(stdout.slice(0, split)), body: JSON.parse(stdout.slice(split + 1)) });
        } catch (failure) { reject(failure); }
      });
    child.stdin.on('error', reject);
    child.stdin.end(body);
  });
}

// This local adapter receives the role verified by the loopback preview server.
export async function handleConfigPreview(req, res, url, json, { denied, signedOut }) {
  if (signedOut) return json({ error: { code: 'UNAUTHENTICATED' } }, 401);
  if (denied) return json({ error: { code: 'PERMISSION_DENIED' } }, 403);
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) return json({ error: { code: 'REQUEST_TOO_LARGE' } }, 413);
    chunks.push(chunk);
  }
  try {
    const result = await evaluate({
      PATH_INFO: url.pathname, REQUEST_METHOD: req.method,
      CONTENT_TYPE: req.headers['content-type'] || '',
      CONTENT_LENGTH: req.headers['content-length'] || '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || 'identity',
    }, Buffer.concat(chunks));
    return json(result.body, result.status);
  } catch {
    return json({ error: { code: 'P3_PREVIEW_ENGINE_UNAVAILABLE' } }, 503);
  }
}
