import { cpSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.resolve(scriptDir, '..');
const guiDir = path.join(repoDir, 'gui');
const sourceDir = path.join(guiDir, 'dist');
const targetDir = path.join(repoDir, 'demo-dist');

/** The commit being built: the CI's own value first, else the checkout's. Undefined when neither is a full sha. */
function builtCommit() {
  let sha = process.env.CF_PAGES_COMMIT_SHA || process.env.WORKERS_CI_COMMIT_SHA || process.env.GITHUB_SHA;
  if (!sha) {
    try {
      sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
    } catch {
      return undefined;
    }
  }
  return /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

const build = spawnSync('npm run build', {
  cwd: guiDir,
  shell: true,
  stdio: 'inherit',
});

if (build.error) throw build.error;
if (build.status !== 0) {
  console.error(`GUI build failed with exit code ${build.status ?? 'unknown'}.`);
  process.exit(build.status ?? 1);
}

rmSync(targetDir, { recursive: true, force: true });
cpSync(sourceDir, targetDir, { recursive: true });

// /version.json lets the project dashboard tell which commit the live demo runs.
const commit = builtCommit();
if (commit) {
  const version = JSON.stringify({ commit, builtAt: new Date().toISOString() }) + '\n';
  writeFileSync(path.join(targetDir, 'version.json'), version);
} else {
  console.warn('version.json skipped: no commit sha found');
}

console.log(`Demo bundle ready: ${targetDir}`);
console.log('Deploy: npx wrangler pages deploy demo-dist --project-name mcp-tournament');
