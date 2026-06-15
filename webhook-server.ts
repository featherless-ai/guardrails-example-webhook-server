// Minimal customer webhook server — a hardcoded allow / deny on each hook.
//
// The guarded-API shim fires TWO webhooks around every chat completion:
//   • pre_inference   — before the model runs.
//   • post_inference  — after the model returns.
// Your endpoint answers each with {action:'allow'} or {action:'block', reason}.
// (The full contract also has a 'modify' action; this example sticks to the two
//  simple ones.)
//
// Everything is hardcoded in the SETTINGS block below, so what the server does
// is obvious from reading the top of this file. Edit the two decision constants
// to demo the whole 2×2 matrix, then restart:
//
//   PRE_DECISION   POST_DECISION   what the client sees
//   ────────────   ─────────────   ─────────────────────────────────────────
//   allow          allow           200  normal completion            (default)
//   deny           allow           400  blocked BEFORE the model ran
//   allow          deny            400  model ran, answer vetoed AFTER it
//   deny           deny            400  blocked at pre (post never fires)
//
// Run it:  npm run webhook:server

import Fastify, { type FastifyRequest } from 'fastify';
import { createHmac, timingSafeEqual } from 'node:crypto';

// ──────────────────────────────────────────────────────────────────────────
// SETTINGS — edit these. The behavior is right here, not in env vars.
// ──────────────────────────────────────────────────────────────────────────

// The fixed answer for each hook. Flip either to 'deny' to block that hook.
// (`as AllowOrDeny` keeps the type as the full pair so editing to 'deny' still
// type-checks — without it TypeScript pins each const to just 'allow'.)
type AllowOrDeny = 'allow' | 'deny';
const PRE_DECISION = 'allow' as AllowOrDeny;
const POST_DECISION = 'allow' as AllowOrDeny;

// The org's signing secret. Leave '' to skip signature checks (fine for a local
// demo). Paste the real secret here to VERIFY each call's HMAC — but don't
// commit a real secret to source control.
const SIGNING_SECRET: string = '';

// Port to listen on. Must match the port ngrok exposes (start-webhook.sh uses
// 3000 too).
const PORT = 3000;

// ──────────────────────────────────────────────────────────────────────────
// Tiny ANSI color helpers — no dependency. Set NO_COLOR=1 to disable.
// ──────────────────────────────────────────────────────────────────────────

const COLOR = !process.env.NO_COLOR;
const paint = (code: number) => (s: string): string => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = {
  dim: paint(2),
  bold: paint(1),
  red: paint(31),
  green: paint(32),
  cyan: paint(36),
};

// ──────────────────────────────────────────────────────────────────────────
// Signature check — only runs when SIGNING_SECRET is non-empty.
// ──────────────────────────────────────────────────────────────────────────

// The shim sends `X-Featherless-Signature: sha256=<hex>`, where <hex> is
// HMAC-SHA256(secret, rawBody). We recompute it and compare in constant time.
function isValidSignature(rawBody: string, secret: string, header: string | undefined): boolean {
  if (!header || !header.startsWith('sha256=')) return false;

  const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const provided = Buffer.from(header);
  const want = Buffer.from(expected);

  // timingSafeEqual throws if the buffers differ in length, so check that first.
  if (provided.length !== want.length) return false;
  return timingSafeEqual(provided, want);
}

// ──────────────────────────────────────────────────────────────────────────
// Server.
// ──────────────────────────────────────────────────────────────────────────

type Decision = { action: 'allow' } | { action: 'block'; reason: string };

// Logger off so the only output is the readable IN/OUT blocks we print per hook
// (Fastify's per-request info lines would otherwise bury them).
const app = Fastify({ logger: false });

// Keep the EXACT raw bytes of each request body. An HMAC must be checked
// against what was actually sent — re-serializing parsed JSON would change
// whitespace/key order and break the signature. So we stash the raw string
// (keyed by request) and still hand Fastify the parsed JSON to use as req.body.
const rawBodyByRequest = new WeakMap<FastifyRequest, string>();
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  const raw = typeof body === 'string' ? body : body.toString();
  rawBodyByRequest.set(req, raw);
  try {
    done(null, JSON.parse(raw));
  } catch (err) {
    done(err instanceof Error ? err : new Error('invalid JSON body'), undefined);
  }
});

app.post('/webhook', async (req, reply) => {
  const body = req.body as { event?: string; request_id?: string };
  const event = body.event ?? '';

  // Step 1 — if a secret is set, reject any request whose signature doesn't match.
  if (SIGNING_SECRET) {
    const header = req.headers['x-featherless-signature'];
    const headerValue = typeof header === 'string' ? header : undefined;
    const rawBody = rawBodyByRequest.get(req) ?? '';

    if (!isValidSignature(rawBody, SIGNING_SECRET, headerValue)) {
      console.warn(c.red(`✖ invalid signature — rejecting  request_id=${body.request_id ?? '(none)'}`));
      return reply.code(401).send({ error: 'invalid_signature' });
    }
  }

  // Step 2 — decide allow/block for this hook. Default to allow; block only when
  // this hook's constant above is 'deny'.
  let decision: Decision = { action: 'allow' };
  if (event === 'pre_inference' && PRE_DECISION === 'deny') {
    decision = { action: 'block', reason: 'Denied by pre_inference guard (set PRE_DECISION to allow).' };
  }
  if (event === 'post_inference' && POST_DECISION === 'deny') {
    decision = { action: 'block', reason: 'Denied by post_inference guard (set POST_DECISION to allow).' };
  }

  // Show the guard's-eye view for the demo: the full payload the shim sent in
  // (pre_inference carries the request messages; post_inference also carries the
  // model's response) and the decision we send back.
  const tint = decision.action === 'allow' ? c.green : c.red;
  console.log(c.bold(c.cyan(`\n── ${event || 'webhook'}  request_id=${body.request_id ?? '(none)'} ──`)));
  console.log(c.dim('IN  ↓ payload from shim:'));
  console.log(JSON.stringify(req.body, null, 2));
  console.log(c.dim('OUT ↑ decision to shim:'), tint(JSON.stringify(decision)));

  return decision;
});

app.listen({ port: PORT, host: '0.0.0.0' }).then(() => {
  console.log(
    c.bold(c.cyan('webhook server ready')) +
      c.dim(`  http://0.0.0.0:${PORT}/webhook  (PRE=${PRE_DECISION}, POST=${POST_DECISION}, verify=${SIGNING_SECRET ? 'on' : 'off'})`),
  );
});
