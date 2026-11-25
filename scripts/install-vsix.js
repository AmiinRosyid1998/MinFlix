// Installs the VSIX built for the current package version into VS Code.
// Usage: npm run install:vsix   (run `npm run package` first)
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const vsix = path.join(root, `${pkg.name}-${pkg.version}.vsix`);

if (!fs.existsSync(vsix)) {
  console.error(`VSIX not found: ${vsix}\nRun "npm run package" first.`);
  process.exit(1);
}

const altCode =
  process.env.LOCALAPPDATA &&
  path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd');

function tryInstall(codeCmd) {
  execSync(`${codeCmd} --install-extension "${vsix}" --force`, { stdio: 'inherit' });
}

try {
  tryInstall('code'); // on PATH
} catch {
  if (altCode && fs.existsSync(altCode)) {
    tryInstall(`"${altCode}"`);
  } else {
    console.error('Could not run the "code" CLI. Install manually:\n  code --install-extension "' + vsix + '" --force');
    process.exit(1);
  }
}

console.log('\nInstalled. Reload VS Code (Developer: Reload Window) to activate.');
