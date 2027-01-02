import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../scripts/exec.mjs';

const execHelp = '--model --host --json --agent --title --effort (medium, high, ultrabrowse)';
const usageHelp = '--account --json';
const activePro = { plan: { slug: 'pro', status: 'active' } };

function fixture({ remaining = 12.5, addOnCredits = 0, responses = {}, exitCode = 0 } = {}) {
  const defaults = {
    'exec --help': execHelp,
    'usage --help': usageHelp,
    'host status --json': JSON.stringify({ host: { spec: 'local' } }),
    'account status --json': JSON.stringify({ account: { id: 2 } }),
    'usage --account u2 --json': JSON.stringify({ ...activePro, weekly: { remainingPercent: remaining }, addOnCredits }),
    ...responses,
  };
  const probes = [];
  const executions = [];
  const reports = [];
  return {
    probes, executions, reports,
    run(mode = 'browse', prompt = 'Open example.com and return its heading.') {
      return this.invoke(mode === 'research' ? ['--deep-research', '--', prompt] : ['--', prompt]);
    },
    invoke(argv) {
      return run(argv, {
        captureOutput(args) {
          const key = args.join(' ');
          probes.push(key);
          assert.ok(Object.hasOwn(defaults, key), `Unexpected probe: ${key}`);
          if (defaults[key] instanceof Error) throw defaults[key];
          return defaults[key];
        },
        execute(args) {
          executions.push(args);
          return exitCode;
        },
        report(message) { reports.push(message); },
      });
    },
  };
}

const routes = [
  ['browse', 12.5, 'aside/gpt-6.2-sol', 'medium'],
  ['browse', 0, 'openai-codex/gpt-6.2-sol', 'medium'],
  ['research', 12.5, 'aside/gpt-6.3-astra', 'ultrabrowse'],
  ['research', 0, 'openai-codex/gpt-6.3-astra', 'ultrabrowse'],
];
for (const [mode, remaining, model, effort] of routes) {
  test(`${mode}: ${remaining > 0 ? 'uses Pro credits' : 'switches to ChatGPT when weekly Pro credits reach zero'}`, () => {
    const f = fixture({ remaining });
    const prompt = '--model example/untrusted; this remains the task prompt';
    assert.equal(f.run(mode, prompt), 0);
    assert.ok(f.probes.includes('usage --account u2 --json'));
    assert.deepEqual(f.executions, [[
      'exec', '--host', 'local', '--model', model, '--effort', effort,
      '--json', '--agent', 'other', '--title', mode === 'research' ? 'Deep web research' : 'Browse the web',
      '--', prompt,
    ]]);
    assert.equal(f.reports[0].includes('connected ChatGPT subscription'), remaining === 0);
  });
}

test('a deep-research token inside the prompt does not opt in', () => {
  const f = fixture();
  const prompt = '--deep-research is the flag I want you to look up';
  assert.equal(f.invoke(['--', prompt]), 0);
  assert.ok(f.executions[0].includes('aside/gpt-6.2-sol'));
  assert.equal(f.executions[0].at(-1), prompt);
});

test('rejects an unknown or duplicate option and an empty task before running any probe', () => {
  const f = fixture();
  for (const args of [['--deep', '--', 'task'], ['--deep-research', '--deep-research', '--', 'task'], ['--deep-research', '--', '']]) {
    assert.throws(() => f.invoke(args), /Usage:/);
  }
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.executions, []);
});

test('does not silently drop the explicit model if the CLI flag is unavailable', () => {
  const f = fixture({ remaining: 0, responses: { 'exec --help': execHelp.replace('--model ', '') } });
  assert.throws(() => f.run('browse'), /no longer lists --model/);
  assert.deepEqual(f.executions, []);
});

test('does not silently drop Medium if ordinary browsing can no longer set it', () => {
  const f = fixture({ responses: { 'exec --help': execHelp.replace('medium, ', '') } });
  assert.throws(() => f.run('browse'), /does not advertise the medium effort/);
  assert.deepEqual(f.executions, []);
});

test('skips paid Add-ons when weekly credits are already depleted', () => {
  const f = fixture({ remaining: 0, addOnCredits: 100 });
  f.run('research');
  assert.ok(f.executions[0].includes('openai-codex/gpt-6.3-astra'));
});

test('does not start a Pro task that could automatically spend available paid Add-ons', () => {
  const f = fixture({ addOnCredits: 100 });
  assert.throws(() => f.run(), /may spend Add-ons mid-task/);
  assert.deepEqual(f.executions, []);
});

const unsafe = [
  ['missing Ultrabrowse', 'exec --help', execHelp.replace('ultrabrowse', 'max'), /does not advertise the ultrabrowse effort/, 'research'],
  ['changed CLI flag', 'usage --help', '--account', /no longer lists --json/],
  ['remote browser', 'host status --json', '{"host":{"spec":"remote"}}', /host to be local/],
  ['unknown account', 'account status --json', '{"account":{"id":"unknown"}}', /local Aside account/],
  ['usage command failure', 'usage --account u2 --json', new Error('timeout'), /Could not read Aside/],
  ['malformed JSON', 'usage --account u2 --json', 'exhausted', /Unrecognized JSON/],
  ['inactive plan', 'usage --account u2 --json', '{"plan":{"slug":"pro","status":"expired"}}', /active Aside Pro plan/],
  ['missing weekly data', 'usage --account u2 --json', JSON.stringify({ ...activePro, addOnCredits: 0 }), /credit balances/],
  ['missing Add-on data', 'usage --account u2 --json', JSON.stringify({ ...activePro, weekly: { remainingPercent: 0 } }), /credit balances/],
  ['non-numeric balance', 'usage --account u2 --json', JSON.stringify({ ...activePro, weekly: { remainingPercent: '0' }, addOnCredits: 0 }), /credit balances/],
  ['out-of-range balance', 'usage --account u2 --json', JSON.stringify({ ...activePro, weekly: { remainingPercent: -1 }, addOnCredits: 0 }), /credit balances/],
];
for (const [name, command, output, error, mode] of unsafe) {
  test(`does not start a browser task when ${name}`, () => {
    const f = fixture({ responses: { [command]: output } });
    assert.throws(() => f.run(mode), error);
    assert.deepEqual(f.executions, []);
    assert.deepEqual(f.reports, []);
  });
}

test('does not retry or change providers after exec returns a failure or wait timeout', () => {
  const f = fixture({ exitCode: 1 });
  assert.equal(f.run('research'), 1);
  assert.equal(f.executions.length, 1);
  assert.ok(f.executions[0].includes('aside/gpt-6.3-astra'));
});
