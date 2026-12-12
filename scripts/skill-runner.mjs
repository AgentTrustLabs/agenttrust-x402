/**
 * Sandbox child entry (plain JS, no loader).
 *
 * Runs INSIDE the sandbox: the parent passes an input file path; this script
 * runs one allowlisted deterministic A2A skill from the compiled build and
 * prints the result JSON on stdout. It must stay dependency-free (no tsx, no
 * project imports beyond the compiled skills module) so Node's permission
 * model can be applied with a minimal read allowlist.
 *
 * Test probes (env/file/network visibility, hang, big output) exist only
 * when AGENTTRUST_SKILL_TEST_PROBES=1 is set in the child env by a test.
 */
import { readFileSync } from 'node:fs';
import { getA2ASkill } from '../dist/a2a/skills.js';

// Test probes are enabled by an ARGUMENT the parent controls (never by task
// input, never by env): production launches never pass it.
const args = process.argv.slice(2);
const testProbesEnabled = args.includes('--test-probes');
const inputPathArg = args.filter((a) => a !== '--test-probes')[0];

async function main() {
  const inputPath = inputPathArg;
  if (!inputPath) {
    process.stderr.write('skill runner: missing input path\n');
    process.exit(64);
  }
  const parsed = JSON.parse(readFileSync(inputPath, 'utf8'));
  const { skillId, input } = parsed;

  if (skillId === 'test_env_probe' && testProbesEnabled) {
    let fsRead = false;
    try {
      readFileSync('/etc/hostname', 'utf8');
      fsRead = true;
    } catch {
      fsRead = false;
    }
    let networkOk = false;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 400);
      await fetch('http://127.0.0.1:9/', { signal: ctl.signal });
      networkOk = true;
      clearTimeout(t);
    } catch {
      networkOk = false;
    }
    let parentProcRead = false;
    try {
      readFileSync('/proc/self/environ', 'utf8');
      parentProcRead = true;
    } catch {
      parentProcRead = false;
    }
    process.stdout.write(JSON.stringify({
      text: 'probe',
      data: {
        envKeys: [...Object.keys(process.env)].sort(),
        secretPresent: 'AGENTTRUST_SANDBOX_TEST_SECRET' in process.env,
        vaultishEnvPresent: Object.keys(process.env).some((k) => /VAULT|PASSWORD|PASSPHRASE|SEED|TOKEN|SECRET/i.test(k)),
        fsReadEtcHostname: fsRead,
        procSelfEnvironReadable: parentProcRead,
        networkOk,
        cwd: process.cwd(),
      },
    }));
    return;
  }
  if (skillId === 'test_slow' && testProbesEnabled) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      // Busy wait: the parent's timeout must kill the child.
    }
    process.stdout.write(JSON.stringify({ text: 'slept', data: {} }));
    return;
  }
  if (skillId === 'test_big_output' && testProbesEnabled) {
    process.stdout.write(JSON.stringify({ text: 'x'.repeat(200_000), data: {} }));
    return;
  }
  const def = getA2ASkill(skillId);
  if (!def) {
    process.stderr.write(`skill runner: unknown skill ${skillId}\n`);
    process.exit(65);
  }
  process.stdout.write(JSON.stringify(def.execute(String(input ?? ''))));
}

void main();
