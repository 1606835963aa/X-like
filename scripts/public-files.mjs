import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const directories = /^(?:src|scripts|tests|docs|design|public|resources|android|ios|\.github|\.githooks)\//;
const files = /^(?:(?:README|CONTRIBUTING|SECURITY)(?:\.[\w-]+)?\.md|LICENSE|index\.html|package(?:-lock)?\.json|tsconfig\.json|vite\.config\.ts|capacitor\.config\.ts|Dockerfile|compose(?:\.offline)?\.yaml|\.dockerignore|\.gitignore|\.gitattributes|\.node-version|\.env\.example)$/;
const publicNetworkRanges = new Set(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']);

export function hasProjectHistory(root = process.cwd()) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim();
    const canonical = name => {
      const resolved = fs.realpathSync(name);
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return canonical(top) === canonical(root);
  } catch {
    if (fs.existsSync(path.join(root, '.git'))) throw new Error('无法读取当前项目的 Git 历史，请检查 Git 和仓库配置');
    return false;
  }
}

function sourceFiles(root) {
  const paths = [];
  const ignored = /(?:^|\/)(?:\.git|node_modules|\.gradle|Pods)(?:\/|$)|^(?:tmp|private|data|release|android\/(?:build|app\/build)|ios\/App\/build)(?:\/|$)/;
  function visit(directory, prefix = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.DS_Store' || entry.name.startsWith('._') || entry.name === '__MACOSX' || entry.name === '.AppleDouble') continue;
      const name = prefix + entry.name;
      if (ignored.test(name) || (!directories.test(name + '/') && !files.test(name))) continue;
      if (entry.isDirectory()) visit(path.join(directory, entry.name), name + '/');
      else paths.push(name);
    }
  }
  visit(root);
  return paths;
}

export function publicFiles(root = process.cwd()) {
  const paths = hasProjectHistory(root)
    ? execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)
    : sourceFiles(root);
  return [...new Set(paths)].filter(name => (directories.test(name) || files.test(name)) && fs.existsSync(path.join(root, name))).sort();
}

export function scanPublicText(name, text, { historical = false } = {}) {
  const issues = [];
  const textFile = /\.(?:md|ts|tsx|mjs|cjs|js|json|ya?ml|xml|gradle|properties|swift|txt|sh|bat|ps1|html|css|svg|ini|conf|toml|csv|plist)$/.test(name) || ['Dockerfile', '.env.example'].includes(name) || name.startsWith('.githooks/');
  const privateFile = /^(?:private|data|release|tmp|node_modules)\//.test(name) || /\.(?:sqlite(?:-wal|-shm)?|db|keystore|p12|pfx|pem)$/.test(name) || /(?:^|\/)\.env(?:\..+)?$/.test(name) && name !== '.env.example';
  if (privateFile) return [{ file: name, line: 0, reason: '私有资料、密钥或本机构建文件' }];
  if (!textFile) return issues;
  for (const [index, line] of text.split('\n').entries()) {
    if (/(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/.test(line)) issues.push({ file: name, line: index + 1, reason: '疑似真实凭证' });
    if (!name.startsWith('tests/')) {
      if (/(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+\//.test(line) || /[A-Z]:\\Users\\[A-Za-z0-9._-]+\\/.test(line)) issues.push({ file: name, line: index + 1, reason: '个人绝对路径' });
    }
    if (!historical || !name.startsWith('tests/')) {
      const joined = [...line.matchAll(/\[(?:\s*['"]?\d{1,3}['"]?\s*,){3}\s*['"]?\d{1,3}['"]?\s*\]\s*\.join\(\s*['"]\.['"]\s*\)/g)].map(match => match[0].match(/\d+/g).join('.'));
      const addresses = (line + ' ' + joined.join(' ')).match(/\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b(?:\/\d+)?/g) || [];
      if (addresses.some(address => address.split('/')[0] !== '192.168.1.100' && !publicNetworkRanges.has(address))) issues.push({ file: name, line: index + 1, reason: '非示例内网地址' });
    }
  }
  return issues;
}

export function checkPublicFiles(root = process.cwd()) {
  const files = publicFiles(root), issues = [];
  for (const file of files) {
    const fullPath = path.join(root, file);
    if (fs.lstatSync(fullPath).isSymbolicLink()) { issues.push({ file, line: 0, reason: '源码包不接收符号链接' }); continue; }
    issues.push(...scanPublicText(file, fs.readFileSync(fullPath, 'utf8')));
  }
  return { files, issues };
}
