// 候选池运行路径解析：数据目录与工作区白名单。
// 数据目录不随代码安装位置漂移——无论插件源码在源工作区还是 profile 的 node_modules，
// 池子都固定落在同一个工作区的 dfy-voice/candidate-pool/，可用环境变量覆盖。
import path from 'node:path';
import { homedir } from 'node:os';

const DEFAULT_WORKSPACE = path.join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');

export function resolveCandidatePaths(env = process.env) {
  const workspace = env.CANDIDATE_POOL_WORKSPACE || DEFAULT_WORKSPACE;
  const dir = env.CANDIDATE_POOL_DIR || path.join(workspace, 'dfy-voice', 'candidate-pool');
  const workspacePaths = String(env.CANDIDATE_POOL_WORKSPACES || workspace)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  return { workspace, dir, workspacePaths };
}
