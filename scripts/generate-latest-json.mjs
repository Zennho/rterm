#!/usr/bin/env node
/**
 * 生成符合 Tauri v2 updater 规范的 latest.json（零外部依赖）。
 *
 * 用法示例：
 *   node scripts/generate-latest-json.mjs \
 *     --version 0.1.1 \
 *     --tag v0.1.1 \
 *     --platform darwin-aarch64 \
 *     --sig target/release/bundle/macos/rterm.app.tar.gz.sig \
 *     --asset rterm-0.1.1-macos-aarch64.app.tar.gz \
 *     --notes "修复若干问题并优化体验" \
 *     --out latest.json
 */

import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      args[name] = 'true';
    } else {
      args[name] = val;
      i++;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const repo = args.repo || 'Zennho/rterm';
const version = args.version;
const tag = args.tag || (version ? `v${version}` : '');
const platform = args.platform || 'darwin-aarch64';
const sigPath = args.sig;
const assetName = args.asset;
const notes = args.notes || '';
const outPath = args.out || 'latest.json';

if (!version || !tag || !sigPath || !assetName) {
  console.error(
    '参数缺失，请提供 --version、--tag（可选）、--sig、--asset（可选 --platform、--repo、--notes、--out）'
  );
  process.exit(1);
}

const signature = fs.readFileSync(sigPath, 'utf8').trim();
if (!signature) {
  console.error(`签名文件为空：${sigPath}`);
  process.exit(1);
}

const url = `https://github.com/${repo}/releases/download/${tag}/${assetName}`;
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    [platform]: {
      signature,
      url
    }
  }
};

fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(`已生成 ${outPath} (${platform} -> ${url})`);
