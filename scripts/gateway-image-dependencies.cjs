// Run INSIDE the built gateway image with networking disabled. Import the real
// runtime dependencies; a successful build alone cannot prove production pruning.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { readFileSync, existsSync, readdirSync, realpathSync, lstatSync } = require('node:fs');
const { join, relative, isAbsolute } = require('node:path');
function verifyGatewayDependencies(appRoot = '/app') {
  const root = realpathSync(appRoot), seen = new Set();
  const gatewayManifest = join(root, 'packages/gateway/package.json');
  const gatewayRequire = createRequire(gatewayManifest);
  const manifest = JSON.parse(readFileSync(gatewayManifest, 'utf8'));
  for (const name of Object.keys(manifest.dependencies).filter(name => !name.startsWith('@idlezero/'))) gatewayRequire(name);
  const forbidden = new Set(['braces', 'micromatch', 'jest', 'ts-jest', 'typescript', 'eslint', 'vite']);
  function contained(path) {
    const real = realpathSync(path), rel = relative(root, real);
    assert(!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'), `dependency escapes image root: ${path}`);
    return real;
  }
  function checkModules(directory) {
    if (!existsSync(directory)) return;
    const real = contained(directory);
    if (seen.has(real)) return;
    seen.add(real);
    for (const name of readdirSync(real)) {
      if (name.startsWith('.')) continue;
      const child = join(real, name);
      if (name.startsWith('@')) for (const scoped of readdirSync(contained(child))) checkPackage(join(child, scoped));
      else checkPackage(child);
    }
  }
  function checkPackage(directory) {
    try { realpathSync(directory); } catch (error) {
      // Yarn's compiled workspace links may be dangling in this runtime image;
      // they have no bytes. Missing metadata in a real directory is different.
      if (error.code === 'ENOENT' && lstatSync(directory).isSymbolicLink()) return;
      throw error;
    }
    const real = contained(directory), file = join(real, 'package.json');
    assert(existsSync(file), `unknown dependency package identity: ${directory}`);
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    assert(pkg && !Array.isArray(pkg) && typeof pkg.name === 'string' && pkg.name.trim(), `unknown dependency package identity: ${directory}`);
    assert(!forbidden.has(pkg.name), `development package shipped: ${pkg.name} at ${directory}`);
    checkModules(join(real, 'node_modules'));
  }
  checkModules(join(root, 'node_modules'));
  checkModules(join(root, 'packages/gateway/node_modules'));
  return 'gateway runtime dependencies import successfully; checked development packages absent';
}
module.exports = { verifyGatewayDependencies };
if (require.main === module) console.log(verifyGatewayDependencies());
