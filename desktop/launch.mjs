import { spawn } from 'node:child_process';
import electron from 'electron';

// IDE 终端可能把自身的 Node 运行模式传给桌面应用。
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const desktop = spawn(electron, ['.'], { env, stdio: 'inherit' });
desktop.on('exit', code => { process.exitCode = code ?? 1; });
