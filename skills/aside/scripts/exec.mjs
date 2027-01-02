import { execFileSync, spawnSync } from 'node:child_process';

const presets = {
  browse: { model: 'gpt-6.2-sol', effort: 'medium', title: 'Browse the web' },
  research: { model: 'gpt-6.3-astra', effort: 'ultrabrowse', title: 'Deep web research' },
};

function capture(args) {
  return execFileSync('aside', args, {
    encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runAside(args) {
  const result = spawnSync('aside', args, { stdio: 'inherit' });
  if (result.error) throw new Error(`Could not start aside exec: ${result.error.message}`);
  return result.status ?? 1;
}

function read(captureOutput, args) {
  try {
    return captureOutput(args);
  } catch {
    throw new Error(`Could not read Aside's ${args.slice(0, 2).join(' ')} output. Run aside guide and check the active local account.`);
  }
}

function readJSON(captureOutput, args) {
  const text = read(captureOutput, args);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Unrecognized JSON from aside ${args.slice(0, 2).join(' ')}. No browser task was started.`);
  }
}

function checkFlags(help, command, flags) {
  const supported = new Set(help.match(/--[\w-]+/g));
  for (const flag of flags) {
    if (!supported.has(flag)) {
      throw new Error(`aside ${command} --help no longer lists ${flag}. Check the CLI before starting a browser task.`);
    }
  }
}

function chooseRoute(usage) {
  const remaining = usage?.weekly?.remainingPercent;
  const addOns = usage?.addOnCredits;
  if (usage?.plan?.slug !== 'pro' || usage?.plan?.status !== 'active') {
    throw new Error('Could not verify an active Aside Pro plan. No model was selected.');
  }
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100 || !Number.isFinite(addOns) || addOns < 0) {
    throw new Error('Unrecognized Aside credit balances. No model was selected.');
  }
  if (remaining === 0) return 'codex';
  if (addOns > 0) {
    throw new Error('Aside Pro and paid Add-on credits are both available. Aside may spend Add-ons mid-task; automatic routing stopped. Ask before starting.');
  }
  return 'aside';
}

export function run(argv, { captureOutput = capture, execute = runAside, report = console.error } = {}) {
  const deepResearch = argv[0] === '--deep-research';
  const [separator, prompt, ...extra] = deepResearch ? argv.slice(1) : argv;
  if (separator !== '--' || !prompt?.trim() || extra.length) {
    throw new Error('Usage: node exec.mjs [--deep-research] -- "<task prompt>"');
  }

  const preset = deepResearch ? presets.research : presets.browse;
  const execHelp = read(captureOutput, ['exec', '--help']);
  checkFlags(execHelp, 'exec', ['--host', '--model', '--effort', '--json', '--agent', '--title']);
  if (!new RegExp(`\\b${preset.effort}\\b`).test(execHelp)) {
    throw new Error(`This Aside CLI does not advertise the ${preset.effort} effort.`);
  }
  checkFlags(read(captureOutput, ['usage', '--help']), 'usage', ['--account', '--json']);

  // Scope the usage lookup to the account used by the active local browser,
  // not the potentially different account behind the CLI login or API token.
  const host = readJSON(captureOutput, ['host', 'status', '--json']);
  if (host?.host?.spec !== 'local') {
    throw new Error('Automatic credit routing requires the active Aside host to be local. No browser task was started.');
  }
  const { account } = readJSON(captureOutput, ['account', 'status', '--json']) ?? {};
  if (!Number.isSafeInteger(account?.id) || account.id < 0) {
    throw new Error('Could not identify the active local Aside account.');
  }
  const usage = readJSON(captureOutput, ['usage', '--account', `u${account.id}`, '--json']);
  const route = chooseRoute(usage);
  const provider = route === 'aside' ? 'aside' : 'openai-codex';
  report(route === 'aside'
    ? '[aside] Using Aside Pro weekly credits.'
    : '[aside] Aside Pro weekly credits are exhausted; using the connected ChatGPT subscription.');

  // Keep Aside's active profile, and never automatically replay a started task.
  return execute(['exec', '--host', 'local', '--model', `${provider}/${preset.model}`, '--effort', preset.effort,
    '--json', '--agent', 'other', '--title', preset.title, '--', prompt]);
}

if (import.meta.main) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.error(`[aside] ${error.message}`);
    process.exitCode = 1;
  }
}
