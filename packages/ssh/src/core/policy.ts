// core/policy.ts —— 命令危险度分级。纯函数，只看命令文本。
// decide 只用于 ssh_exec / ssh_sudo。上传覆盖和隧道确认不走这里。

export type Danger = "read" | "write" | "destructive";
export type Decision = "run" | "confirm" | "deny";
export type ConfirmLevel = "destructive" | "write" | "always";

export interface Verdict {
  danger: Danger;
  /** 给人看的「这条命令会做什么」 */
  summary: string;
}

export interface Policy {
  readonly: boolean;
  confirm: ConfirmLevel;
}

export interface PolicyHost {
  id: string;
  tags?: string[];
}

/** 非生产主机的会话级 write 授权。生产主机不得授予，调用方也不应传入。 */
export interface SessionGrant {
  hostId: string;
  untilMs: number;
}

interface Rule {
  danger: Exclude<Danger, "read">;
  summary: string;
  test: (command: string) => boolean;
}

const DESTRUCTIVE: Rule[] = [
  { danger: "destructive", summary: "fork 炸弹", test: (c) => /:\(\)\{/.test(c.replace(/\s/g, "")) },
  {
    danger: "destructive",
    summary: "把解码后的内容交给 shell 执行",
    test: (c) => /\bbase64\b[\s\S]*(?:-d\b|--decode\b)[\s\S]*\|\s*(?:sh|bash|zsh|dash)\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "清理 Docker 资源",
    test: (c) => /\bdocker\s+(?:system|image|container|volume|builder)\s+prune\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "删除容器或镜像",
    test: (c) => /\bdocker\s+(?:rm|rmi)\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "删除文件或目录",
    test: (c) => /\brm\b/.test(c) && !/^\s*rm\s+--(?:help|version)\s*$/.test(c),
  },
  {
    danger: "destructive",
    summary: "find 删除匹配文件",
    test: (c) => /\bfind\b/.test(c) && (/\s-delete\b/.test(c) || /\s-exec\s+rm\b/.test(c)),
  },
  {
    danger: "destructive",
    summary: "停止、禁用或屏蔽服务",
    test: (c) => /\bsystemctl\s+(?:stop|disable|mask)\b/.test(c),
  },
  { danger: "destructive", summary: "格式化磁盘", test: (c) => /\bmkfs(?:\.\w+)?\b/.test(c) },
  { danger: "destructive", summary: "dd 写入设备或文件", test: (c) => /\bdd\b[\s\S]*\bof=/.test(c) },
  {
    danger: "destructive",
    summary: "覆盖 /etc 或 /boot 下的文件",
    test: (c) => fileRedirectTarget(c, "/etc", "/boot") !== null,
  },
  { danger: "destructive", summary: "丢弃未提交的本地修改", test: (c) => /\bgit\s+reset\b[\s\S]*--hard\b/.test(c) },
  {
    danger: "destructive",
    summary: "删除未跟踪文件",
    test: (c) => /\bgit\s+clean\b/.test(c) && /\s-[A-Za-z]*[fd]/.test(c),
  },
  {
    danger: "destructive",
    summary: "强制杀死进程",
    test: (c) => /\bkill\b[\s\S]*\s-(?:9|KILL|SIGKILL)\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "关闭或重启机器",
    test: (c) => /(?:^|[\s;&|`(])(?:reboot|shutdown|halt|poweroff)\b/.test(c),
  },
  { danger: "destructive", summary: "删除用户或用户组", test: (c) => /\b(?:userdel|groupdel)\b/.test(c) },
  {
    danger: "destructive",
    summary: "清空防火墙规则",
    test: (c) => /\b(?:iptables|ip6tables)\b/.test(c) && /(?:\s-F\b|--flush\b)/.test(c),
  },
  {
    danger: "destructive",
    summary: "递归放开全部权限",
    test: (c) => /\bchmod\b/.test(c) && /\s-R\b/.test(c) && /\b0*777\b/.test(c),
  },
  // 以下曾经漏判：只读模式下被当只读命令直接放行（实测 rsync --delete 在
  // readonly 下成功执行）。按名称杀进程比 kill -9 更危险：模式匹配错了
  // 会误杀无辜进程。
  {
    danger: "destructive",
    summary: "按名称杀进程",
    test: (c) => /\b(?:pkill|killall)\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "删除定时任务",
    test: (c) => /\bcrontab\b/.test(c) && /\s-r\b/.test(c),
  },
  { danger: "destructive", summary: "覆写并删除文件", test: (c) => /\bshred\b/.test(c) },
  { danger: "destructive", summary: "删除单个文件", test: (c) => /\bunlink\b/.test(c) },
  {
    danger: "destructive",
    summary: "rsync 同步并删除多余文件",
    test: (c) => /\brsync\b/.test(c) && /--delete\b/.test(c),
  },
  {
    danger: "destructive",
    summary: "强制推送覆盖远端分支",
    test: (c) => /\bgit\s+push\b/.test(c) && /(?:--force\b|--mirror\b|--delete\b|(?:^|\s)-f(?:\s|$))/.test(c),
  },
];

const WRITE: Rule[] = [
  { danger: "write", summary: "原地修改文件", test: (c) => /\bsed\b/.test(c) && /(?:\s-i\b|--in-place\b)/.test(c) },
  {
    danger: "write",
    summary: "重启或设置服务开机启动",
    test: (c) => /\bsystemctl\s+(?:restart|reload|enable)\b/.test(c),
  },
  {
    danger: "write",
    summary: "变更 compose 项目",
    test: (c) => /\bdocker(?:\s+|-)compose\b[\s\S]*\b(?:up|down)\b/.test(c),
  },
  {
    danger: "write",
    summary: "启动、停止或重启容器",
    test: (c) => /\bdocker\s+(?:run|stop|restart)\b/.test(c),
  },
  {
    danger: "write",
    summary: "安装或卸载软件包",
    test: (c) =>
      /\b(?:apt-get|apt|yum|dnf|apk|pacman|zypper|brew|npm|pnpm|yarn|pip3|pip)\b/.test(c) &&
      /\b(?:install|remove|uninstall|purge|erase|add|del)\b/.test(c),
  },
  {
    danger: "write",
    summary: "移动、复制或修改文件",
    test: (c) => /\b(?:mv|cp|install|chmod|chown|tee|truncate)\b/.test(c),
  },
  // 下面三条曾经漏判：只读模式下 mkdir/touch/ln 会被当成只读命令直接放行，
  // 等于「只读」承诺失效（实测 `mkdir -p /tmp/x1` 在 readonly 下成功执行）。
  { danger: "write", summary: "创建目录", test: (c) => /\bmkdir\b/.test(c) },
  { danger: "write", summary: "创建或更新时间戳", test: (c) => /\btouch\b/.test(c) },
  { danger: "write", summary: "创建链接", test: (c) => /\bln\b/.test(c) },
  // git checkout 会覆盖工作区文件（`-- .`、`-- file`、`<commit> -- file` 都是写）；
  // 只切分支/新建分支的 checkout 仍是读。
  {
    danger: "write",
    summary: "用 git checkout 覆盖工作区文件",
    test: (c) => /\bgit\s+checkout\b/.test(c) && (/\s--(?:\s|$)/.test(c) || /\bcheckout\s+\./.test(c)),
  },
  { danger: "write", summary: "把输出写入文件", test: (c) => fileRedirectTarget(c) !== null },
  { danger: "write", summary: "执行动态拼接的命令，无法静态确认", test: (c) => /\beval\b/.test(c) },
  // 下载/同步类曾经漏判为 read（实测 tar czf、curl -o 在 readonly 下成功落盘）
  { danger: "write", summary: "rsync 同步文件", test: (c) => /\brsync\b/.test(c) },
  { danger: "write", summary: "推送提交到远端仓库", test: (c) => /\bgit\s+push\b/.test(c) },
  {
    danger: "write",
    summary: "打包或解包归档",
    // 列表/比对（-t、-d、--list、--diff）仍是读；老式写法 `tar czf x.tar.gz dir` 不带横杠，
    // 也要能命中（ tar 后第一个 token 就含 c/x/u/r/A）。
    test: (c) =>
      /\btar\b/.test(c) &&
      (/(?:^|\s)-[A-Za-z]*[cxurA]/.test(c) ||
        /\btar\s+[A-Za-z]*[cxurA]/.test(c) ||
        /--(?:create|extract|append|update|concatenate|catenate)\b/.test(c)),
  },
  {
    danger: "write",
    summary: "curl 下载或上传到文件",
    // -o/-O/-T/--output 落盘才是写；健康检查惯用的 `-o /dev/null` 保持只读。
    test: (c) =>
      /\bcurl\b/.test(c) &&
      /(?:^|\s)-[A-Za-z]*[oOT](?:\s|$)|--output(?:-file)?\b/.test(c) &&
      !/(?:^|\s)-(?:o|T)\s*\/dev\/null(?:\s|$)/.test(c) &&
      !/--output(?:-file)?\s+\/dev\/null(?:\s|$)/.test(c),
  },
  {
    danger: "write",
    summary: "wget 下载文件",
    // -O- 输出到 stdout（管道场景）仍是读。
    test: (c) => /\bwget\b/.test(c) && !/(?:^|\s)-[A-Za-z]*O-/.test(c),
  },
  {
    danger: "write",
    summary: "进入容器执行命令",
    // exec 进容器执行什么静态分析看不见；容器内若跟 rm 等，destructive 规则先行命中。
    test: (c) => /\bdocker\s+exec\b/.test(c),
  },
];

/** 文件重定向的目标。`2>&1` 和 `>/dev/null` 不算写文件。指定 prefixes 时只返回命中的目标。 */
function fileRedirectTarget(command: string, ...prefixes: string[]): string | null {
  // 前一个字符是 `-` 或 `=` 时是 `->` / `=>`，不是重定向。`>=` 由 `(?!=)` 排掉。
  const re = /(^|[^>])>{1,2}(?!=)\s*([^\s;&|]+)/g;
  for (const match of command.matchAll(re)) {
    const prev = match[1];
    const target = match[2];
    if (prev === "-" || prev === "=") continue;
    if (target.startsWith("&") || target === "/dev/null") continue;
    if (prefixes.length === 0 || prefixes.some((p) => target === p || target.startsWith(p + "/"))) return target;
  }
  return null;
}

export function classify(command: string): Verdict {
  const commandText = command.trim();
  for (const rule of [...DESTRUCTIVE, ...WRITE]) {
    if (rule.test(commandText)) return { danger: rule.danger, summary: rule.summary };
  }
  return { danger: "read", summary: "只读命令" };
}

export function isProdHost(host: PolicyHost): boolean {
  return host.tags?.includes("prod") === true;
}

function grantCovers(grant: SessionGrant | null | undefined, host: PolicyHost, nowMs: number): boolean {
  return !!grant && grant.hostId === host.id && grant.untilMs > nowMs && !isProdHost(host);
}

export function decide(
  verdict: Verdict,
  policy: Policy,
  host: PolicyHost,
  grant?: SessionGrant | null,
  nowMs: number = Date.now(),
): Decision {
  if (verdict.danger === "read") return policy.confirm === "always" ? "confirm" : "run";
  if (policy.readonly) return "deny";
  if (verdict.danger === "destructive") return "confirm";
  if (isProdHost(host)) return "confirm";
  if (grantCovers(grant, host, nowMs)) return "run";
  if (policy.confirm === "destructive") return "run";
  return "confirm";
}
