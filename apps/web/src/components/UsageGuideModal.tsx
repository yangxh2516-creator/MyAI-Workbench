import { BookOpen, Layers, Lock, MessageSquare, ShieldCheck, Split, X } from "lucide-react";

interface UsageGuideModalProps {
  onClose: () => void;
}

export function UsageGuideModal({ onClose }: UsageGuideModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="MyAI 完整用法说明"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[86vh] w-full max-w-[700px] flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--bg-card)] shadow-[0_20px_60px_rgba(15,23,42,0.22)]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-[var(--accent-primary)]" />
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              MyAI 完整用法说明：为什么这样设计
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="cursor-pointer rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px] leading-relaxed text-[var(--text-secondary)]">
          {/* Section 1: Why MyAI exists */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-4">
            <div className="mb-1.5 flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <MessageSquare className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>1. 为什么要同时有「独立单间」和「公共圆桌」？</span>
            </div>
            <p className="mb-2">
              用多个 AI 一起干活时，常见两种走法都有硬伤：
            </p>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>
                <strong className="text-[var(--text-primary)]">自己开 4 个网页来回贴（人肉中转站）</strong>：模型确实互不干扰，但你要不停复制粘贴背景、把 A 的意见搬给 B、把规则重复交代 4 遍，聊几轮就累了。
              </li>
              <li>
                <strong className="text-[var(--text-primary)]">把几个模型直接拉进一个大群（同质化锚定）</strong>：省了复制粘贴，但后发言的 AI 看到第一个 AI 的答案后，很容易顺着它的思路附和或小修小补，失去多模型独立判断的价值。
              </li>
            </ul>
            <p className="mt-2.5 text-[var(--text-primary)]">
              <strong>MyAI 的做法是把两者的好处合二为一</strong>：用「默认物理隔离的单间 + 背靠背真盲评」保住独立思考，再用「按需手动补充圆桌消息 + 一键回传圆桌 + 共享规则小黑板」干掉人肉复制粘贴。
            </p>
          </div>

          {/* Section 2: Anti-peeking & anti-homogenization */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Split className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>2. 到底如何防止「偷看对方」和「互相附和同质化」？</span>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">① 单间默认与圆桌物理隔离</div>
                <p className="text-[12.5px]">
                  每个 AI 的「单间」拥有独立会话，<strong>默认既看不到公共圆桌的记录，也看不到其他 AI 单间里的任何内容</strong>。需要圆桌背景时，可在单间底部主动点<strong>「补充圆桌消息」</strong>（选最近 N 条、全部或手动勾选），并通过<strong>「本设备已发送记录」</strong>随时核对已带入清单；阶段讨论告一段落后，可手动点<strong>「提炼阶段结论」</strong>生成精简结论卡（过滤试错噪音），后续进圆桌发言时会优先携带这份结论卡。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">② 背靠背真盲评（冻结同一份材料）</div>
                <p className="text-[12.5px]">
                  在圆桌开启<strong>「背靠背派发」</strong>后，同一份问题和上下文会被冻结并分别送进干净临时会话独立作答（不带单间笔记、圆桌历史或黑板）。公开之前，各份首答彼此完全不可见，也不进入导出；等你点击<strong>「公开到圆桌」</strong>，全部首答才一次性亮相展开对质。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">③ 并行齐发 / 顺序发言 vs 自动接力</div>
                <p className="text-[12.5px]">
                  圆桌默认<strong>「并行齐发」</strong>（多位 AI 同时独立作答；写入权限下防冲突依次执行），也可切<strong>「顺序发言」</strong>（拖动头像控制先后顺序）。点选上方成员芯片可常驻记住收件人，无需每句手打 @。若 AI 在正文里 @ 其他成员，会按工作当前持久化权限触发<strong>自动接力</strong>（受跳数上限默认 3 跳与「仅允许手动点名」开关约束，且绝不继承单次临时放行权限）：在可写工作里，即使人类本轮选的是只读，接力轮仍按工作的写入策略执行、可以改文件；如果想全程只读，请把工作的写入策略设为只读。放在<strong>引用块（&gt;）、反引号代码块或 `@ 空格`</strong> 中的提及不会误触发接力。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">④ 强制只读与弱只读明示</div>
                <p className="text-[12.5px]">
                  盲答强制只读，每个成员在独立临时目录中运行；对于仅靠提示词约束的「弱只读」引擎，盲答前会显式提醒并需你勾选确认，不把边界藏起来。
                </p>
              </div>
            </div>
          </div>

          {/* Section 3: No human relay station */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[var(--text-primary)]">
              <Layers className="h-4 w-4 text-[var(--accent-primary)]" />
              <span>3. 既然隔离了，为什么不用你当「人肉中转站」？</span>
            </div>
            <ul className="space-y-2 pl-1">
              <li className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                <strong className="text-[var(--text-primary)]">一键回传 &amp; 多选引用</strong>：在单间聊出有价值的结论后，悬停消息点<strong>「回传圆桌」</strong>，或点右上角<strong>「多选引用」</strong>勾选几条关键消息，直接带回圆桌让其他 AI 评审对质，免去复制粘贴。
              </li>
              <li className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                <strong className="text-[var(--text-primary)]">规则小黑板（全房间共享）</strong>：聊天记录按房间隔离，但你在右侧<strong>「规则小黑板」</strong>拍板确认的约束、术语、架构决定会自动同步给圆桌与所有单间——<strong>只需定一次规矩，不用每个窗口反复叮嘱</strong>，随时可复议修改。
              </li>
              <li className="rounded-lg border border-[var(--border-hairline)] px-3 py-2">
                <strong className="text-[var(--text-primary)]">三种工作模式按需切换</strong>：
                <span className="mt-1 block text-[12px] text-[var(--text-muted)]">
                  · <strong>标准模式</strong>：圆桌需 @ 点名才回复，单间与圆桌完全手动控制流转。<br />
                  · <strong>闲聊群模式</strong>：圆桌免 @ 广播，成员按意愿回复或静默，适合头脑风暴。<br />
                  · <strong>自主递交模式</strong>：AI 可在单间默默试错，只在有阶段成果或需评审时向圆桌递交摘要（并附「查看单间原文」回链），全程受跳数上限控制。
                </span>
              </li>
            </ul>
          </div>

          {/* Section 4: Safety */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-3.5 text-[12.5px]">
            <div className="mb-1 flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <ShieldCheck className="h-4 w-4 text-[var(--status-ok)]" />
              <span>4. 落盘安全与本地存储</span>
            </div>
            <p>
              所有对话默认<strong>只读</strong>；切换到写入模式执行文件修改前，绑定了 Git 仓库的工作会自动保存快照（支持一键回退、撤销回退与钉住关键快照）。全部记录、记忆与加密密钥仅保存在本机，对话内容只发给你选中的对应模型服务。
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--bg-sidebar)] px-5 py-3 text-[12px] text-[var(--text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            <Lock className="h-3.5 w-3.5" />
            <span>随时可在「设置 → 关于」或输入框敲 <code className="rounded bg-[var(--bg-card)] px-1 font-mono text-[var(--text-primary)]">/guide</code> 再次查看</span>
          </span>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg bg-[var(--accent-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--on-primary)] transition hover:opacity-90"
          >
            我知道了
          </button>
        </div>
      </section>
    </div>
  );
}
