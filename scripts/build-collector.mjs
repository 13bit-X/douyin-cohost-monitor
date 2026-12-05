import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const binaryName = process.platform === 'win32' ? 'douyin-collector.exe' : 'douyin-collector';
const output = fileURLToPath(new URL(`../data/bin/${binaryName}`, import.meta.url));
const source = fileURLToPath(new URL('../collector/', import.meta.url));
const goExecutable = process.env.GO_EXECUTABLE || 'go';

mkdirSync(dirname(output), { recursive: true });
const result = spawnSync(goExecutable, ['build', '-mod=readonly', '-trimpath', '-o', output, '.'], {
  cwd: source,
  env: { ...process.env, CGO_ENABLED: '0' },
  stdio: 'inherit',
  windowsHide: true,
});

if (result.error?.code === 'ENOENT') {
  console.error('未找到 Go。请安装 Go 1.26 或通过 GO_EXECUTABLE 指定可执行文件。');
  process.exitCode = 1;
} else if (result.error) {
  console.error(result.error.message);
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
  if (process.exitCode === 0) console.info('采集器已构建到 %s', output);
}
