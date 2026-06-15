// Simple OpenAI client → the guarded-API shim → real Featherless inference.
//
//   this client ──/v1/chat/completions──▶ shim :8001 ──▶ api.featherless.ai
//                                           │
//                                           └─ pre/post webhooks ─▶ your guard
//
// The shim is OpenAI-compatible, so we use the stock `openai` SDK and only change
// `baseURL` to point at the shim. The shim passes our bearer token straight
// through to Featherless, so `apiKey` is just your Featherless API key.
//
// Two request shapes a real client needs:
//   • single  — one user message, one reply.
//   • tools   — a full tool-calling cycle: the model asks for a tool, we run it
//               locally, feed the result back, and the model answers.
//
// Edit the SETTINGS block below (key, shim URL, model), then:
//   npm run client          # interactive menu — pick 1 / 2 / 3 to send a request
//   npm run client:single   # one-shot: just the single message
//   npm run client:tools    # one-shot: just the tool cycle

import OpenAI from 'openai';
import * as readline from 'node:readline/promises';

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type Tool = OpenAI.Chat.Completions.ChatCompletionTool;

// ──────────────────────────────────────────────────────────────────────────
// SETTINGS — baked in. Edit these three, then `npm run client`. DON'T commit
// a real key.
// ──────────────────────────────────────────────────────────────────────────

// Your Featherless API key (rc_…). The shim passes it through to Featherless.
const API_KEY: string = '';

// The shim's OpenAI base URL — must end in /v1.
//   production: https://guarded-api.featherless.ai/v1
//   local shim: http://127.0.0.1:8001/v1
const SHIM_BASE_URL = 'https://guarded-api.featherless.ai/v1';

// Any tool-capable model on your plan.
const MODEL = 'zai-org/GLM-5.1';

// ──────────────────────────────────────────────────────────────────────────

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

if (API_KEY === 'rc_paste_your_key_here') {
  console.error(c.red('✖ paste your Featherless API key into API_KEY at the top of client.ts.'));
  process.exit(1);
}

// We stash the raw body of any error response here so printError can surface the
// shim's block reason. The OpenAI SDK keeps only the body's `error` field on the
// thrown APIError, so a sibling `reason` the shim sends would otherwise be lost.
let lastErrorBody: string | null = null;

const client = new OpenAI({
  apiKey: API_KEY,
  baseURL: SHIM_BASE_URL,
  // Wrap fetch to capture the full body of any non-2xx response. clone() first so
  // the SDK can still read the body to build its own error.
  fetch: async (input, init) => {
    lastErrorBody = null;
    const res = await fetch(input as Parameters<typeof fetch>[0], init as RequestInit);
    if (!res.ok) lastErrorBody = await res.clone().text().catch(() => null);
    return res;
  },
});

// ──────────────────────────────────────────────────────────────────────────
// Flow 1 — a single message. `ask` sends one user message and prints the reply;
// `singleMessage` is just the canned demo prompt.
// ──────────────────────────────────────────────────────────────────────────

async function ask(userText: string): Promise<void> {
  const res = await client.chat.completions.create({
    model: MODEL,
    messages: [
      { role: 'system', content: 'You are a concise assistant. Answer in one sentence.' },
      { role: 'user', content: userText },
    ],
  });
  console.log(c.green('assistant:'), res.choices[0].message.content ?? '(no content)');
}

async function singleMessage(): Promise<void> {
  console.log(c.bold(c.cyan(`\n── single message → ${SHIM_BASE_URL}  (model: ${MODEL}) ──`)));
  await ask('What is the capital of Japan?');
}

// ──────────────────────────────────────────────────────────────────────────
// Flow 2 — a complete tool-calling cycle.
// ──────────────────────────────────────────────────────────────────────────

// The one tool we expose to the model.
const tools: Tool[] = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Get the current weather for a city.',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string', description: 'City name, e.g. "Tokyo"' } },
        required: ['city'],
      },
    },
  },
];

// Our local implementation of that tool — canned so the example is deterministic.
function runTool(name: string, argsJson: string): string {
  if (name === 'get_weather') {
    const { city } = JSON.parse(argsJson || '{}') as { city?: string };
    return JSON.stringify({ city: city ?? 'unknown', temp_c: 21, condition: 'sunny' });
  }
  return JSON.stringify({ error: `unknown tool: ${name}` });
}

async function toolCycle(): Promise<void> {
  console.log(c.bold(c.cyan(`\n── tool cycle → ${SHIM_BASE_URL}  (model: ${MODEL}) ──`)));
  const messages: Msg[] = [
    { role: 'system', content: 'Use the tools available to you when helpful. Answer in one sentence.' },
    { role: 'user', content: "What's the weather in Tokyo right now?" },
  ];

  // Loop: ask the model; if it requests tools, run them and feed results back;
  // stop once it returns a normal answer. A few turns is plenty for one tool.
  for (let turn = 1; turn <= 4; turn++) {
    const res = await client.chat.completions.create({ model: MODEL, messages, tools, tool_choice: 'auto' });
    const msg = res.choices[0].message;
    messages.push(msg as Msg); // record the assistant turn (tool_calls or final answer)

    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      console.log(c.green('assistant:'), msg.content ?? '(no content)');
      return;
    }

    for (const call of toolCalls) {
      if (call.type !== 'function') continue; // we only handle function tools here
      const { name, arguments: argsJson } = call.function;
      const result = runTool(name, argsJson);
      console.log(c.dim(`  ↳ turn ${turn}: model called ${name}(${argsJson}) → ${result}`));
      messages.push({ role: 'tool', tool_call_id: call.id, content: result });
    }
  }
  console.log(c.red('✖ tool cycle did not converge within 4 turns.'));
}

// ──────────────────────────────────────────────────────────────────────────
// Errors — the shim returns 400 {error:'blocked', reason} when a webhook DENIES
// a hook; surface that clearly so the deny matrix is visible from the client.
// ──────────────────────────────────────────────────────────────────────────

function printError(err: unknown): void {
  if (err instanceof OpenAI.APIError) {
    // Print the shim's raw JSON response (captured by the custom fetch above).
    console.error(c.red(`\n✖ HTTP ${err.status} from the shim:`), lastErrorBody ?? JSON.stringify(err.error));
  } else {
    console.error(c.red('\n✖'), err instanceof Error ? err.message : err);
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Interactive menu — pick 1 / 2 / 3 to send a request; q to quit.
// ──────────────────────────────────────────────────────────────────────────

async function interactive(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      console.log(
        c.bold(c.cyan(`\nguarded-API client → ${SHIM_BASE_URL}  (model: ${MODEL})`)) +
          `\n  1) single message  — "What is the capital of Japan?"` +
          `\n  2) tool cycle      — weather in Tokyo (uses get_weather)` +
          `\n  3) custom message  — type your own` +
          c.dim(`\n  q) quit`),
      );
      const choice = (await rl.question('> ')).trim().toLowerCase();
      if (choice === 'q' || choice === 'quit') break;

      try {
        if (choice === '1') await singleMessage();
        else if (choice === '2') await toolCycle();
        else if (choice === '3') {
          const text = (await rl.question('your message: ')).trim();
          if (text) await ask(text);
        } else {
          console.log('  (enter 1, 2, 3, or q)');
        }
      } catch (err) {
        // Keep the menu alive even if one request fails (e.g. a 400 block).
        printError(err);
      }
    }
  } finally {
    rl.close();
  }
}

// ──────────────────────────────────────────────────────────────────────────
// Entry point — no arg → interactive menu; single|tools|both → run once.
// ──────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const arg = (process.argv[2] ?? '').toLowerCase();
  switch (arg) {
    case 'single': await singleMessage(); break;
    case 'tools': await toolCycle(); break;
    case 'both': await singleMessage(); await toolCycle(); break;
    default: await interactive(); // npm run client → interactive 1 / 2 / 3 menu
  }
}

main().catch((err: unknown) => {
  printError(err);
  process.exit(1);
});
