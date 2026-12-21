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
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-sidebar)] p-4">
            <h3 className="mb-2 font-semibold text-[var(--text-primary)]">v0.2.1 · 从这几件事开始</h3>
            <ul className="list-disc space-y-2 pl-4">
              <li>一个接口用多个模型。在设置的引擎页添加自定义 OpenAI 兼容 API，每个模型使用不同的成员 ID。同一把密钥需要有相应模型的权限，每次调用单独计费。</li>
              <li>想试另一条路线，在圆桌消息上点「从此处分叉」。默认不带单间，按需选择成员后再创建。新会话仍使用原项目目录，改文件会影响原项目。</li>
              <li>想追溯依据，展开盲答汇总或复核单，查看原始来源与回执。同源引用保留各方观点。需要找反例时，选能强制只读的成员，开启本次深度验证，公开首轮时再决定是否继续。</li>
              <li>用任务树区分 AI 交付与人类核验。协作时间线展示实际接力和返工，点击可回看对应消息。</li>
              <li>手机连接默认只读。配对前选择项目和单间，核对设备数字后分别授予协作或计划控制。非强只读成员可能修改文件。</li>
              <li>Codex 双通道可设置 API 预算和预留。估算值仅供参考，请到服务商后台核实余额与限额。</li>
            </ul>
          </section>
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
                <p className="mt-1 text-[12.5px]">
                  电脑端在「常规协作」或「自主递交」圆桌回答询问卡时，点选和手写答复都先交给提问成员。该成员回复时可继续点名接力。「闲聊群」、单间、手机答复和超时自动选择不会触发这种接力。
                </p>
                <p className="mt-1 text-[12.5px]">
                  改名后，输入 @ 搜索昵称，选中成员会填入固定 ID。直接写中文昵称时，后面加空格或标点。可在「设置 → 引擎」查看有效别名。系统保留最近三个有效旧昵称，重名时请用固定 ID。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">运行中补充或排队</div>
                <p className="text-[12.5px]">
                  常驻 Codex 运行时，先看发送框显示的接收人和权限。单间可直接发送，圆桌可点名单个成员或选中一个头像。看到「发到本轮」时，可补充文字和最多四张图片。只有一位成员运行且未指定其他人时，默认补充给这位成员。点「加入排队」或按 Alt+Enter 可留到下一轮。
                  用户消息旁按成员显示送达进度。「排队中」仍在等待执行，「已纳入输入」只说明输入清单里包含这条消息，可能是片段。「仍在上一轮」表示该成员还在处理较早的请求。
                  「本轮已接收」表示引擎已接收消息，正在执行的命令可能仍会继续。若送达未确认，请先核对回复。文档、广播、盲答、独立复核和不支持即时补充的引擎沿用原发送流程。切回项目时会恢复正在运行的公开进度、最近工具活动和已生成正文。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">时间线与任务树</div>
                <p>「普通聊天自动打勾」默认只匹配本轮已出现的标题和验收标准。选择「共享可做步骤」后，本工作圆桌和单间会收到可做项及已核验但缺 AI 依据的步骤标题和验收标准。编辑计划内容后需重新开启共享。AI 在回复中提交交付和验证依据后，系统核对并记录第一勾，人类核验和后续放行仍由你决定。已核验步骤可在 AI 重新验证后补交依据，保留你的核验和后续进度。旧消息不会自动补勾。</p>
                <p className="text-[12.5px]">
                  每个工作会记住右栏的页签和开合状态。可识别的公开工作进度收在回复上方的「工作过程」，展开后查看。复制答复只复制正文。「时间线」按时间记录实际发生的协作，默认显示重点。点「全部」查看普通往返和历史运行，搜索会查找所有已加载的记录。点事件回到原消息，点信息图标查看排队时间、开始时间和本轮输入。虚线表示同时传入的同组回复。
                  「任务树」按计划的前置关系分层，同层步骤可以并行，实线表示可继续，虚线表示仍在等待前置步骤。任务树会按窗口宽度排布分支，换行的同层步骤仍可并行。拖动右栏左边缘调整宽度，双击恢复自动宽度。点「放大查看」后用加减按钮缩放，点百分比复位，按 Esc 返回。悬停步骤可突出相连的路径。可新建计划、导入 JSON 草稿，或请 AI 只读起草（使用额度）。「整个项目」优先摘选较早约定和后续修正，「近期讨论」只整理最近的话题。多成员工作用圆桌，单成员工作用本单间。起草有独立运行记录，不会向单间发消息或接续聊天会话。可从「时间线 → 全部」打开起草详情，查看并另存草稿。检查草稿、勾选前置步骤后保存。自己完成的步骤可以直接打勾。关联了 AI 回复的步骤，打勾即验收这份回复。取消勾选会重新打开依赖它的后续步骤，操作记录可从计划历史查看。所有前置步骤验收后，才能验收下一步。退回需要填写原因，返工后的回复可以继续关联到原步骤。
                  打开步骤可追溯已关联运行的触发消息、输入、耗时、文件变动和复核记录。调整执行中的计划会停止后续派发。重试会把要求追加到原房间输入框，检查收件人、草稿和权限后再发送。分叉会创建新工作。
                  点「请 AI 检查并打勾」，或从「给 AI 看任务树」选步骤并勾选「由 AI 批量检查并打勾」。发送后，AI 提交交付物和验证依据，通过检查即可记录 AI 完成。人类核验仍由你决定。点「允许后续先做」可在核验前放行依赖任务，不会自动派单。已核验的步骤可点「请 AI 补交完成依据」，保留原核验。「请 AI 补充步骤」和明确要求先申请的打勾仍需在「AI 建议」中确认。历史草稿按工作保存，正式计划存在时可以选择部分步骤追加，也可在「历史草稿」从本机 JSON 选步骤追加。点「给 AI 看任务树」选取全部、未完成、可开始或任意步骤，检查目标和验收标准，将引用放入当前房间输入框。只有发送后成员才会收到这段引用。未提交的编辑保存在本机，计划版本变化后不会自动覆盖。可点「放弃暂存」清除上次编辑，保留正式计划和历史草稿。
                  应用重启后如有中断，点「待处理 → 重启后待核对」。检查原请求、已有结果和文件后再保存结论。核对不会续跑、授权或验收。可在「工作总览 → 中断核对 → 全部记录」重新核对。
                  左侧「工作总览」可按天看验收与运行结果，点成员筛选他正在处理或排队的工作。点编号回到原消息，点验收步骤或可开始步骤回到任务树。历史简报中的运行占用和待处理始终显示刷新时的状态。当前工作的灵动岛显示待核验数量，点开后在主窗口核验，优先查看阻塞后续任务的步骤。没有待核验事项时可直接打开任务树。
                  「模拟推进」可练习并行派单、独立复核和人工验收，或演练连续失败、结果不明和权限不足。只操作示例或当前计划副本，关闭即清空，不消耗模型额度。展开当前计划副本中的可派出步骤，可核对本房间的模型推荐、验收和速度依据，不会替你修改模型与思考强度。
                  「小黑板 → 项目记忆」按工作和房间分别保留手记。可以填写理由、按本房间气泡显示的编号关联原文和查找记忆。保存前先核对来源片段。勾选后预览，放入输入框并发送才会分享。修改和删除不会改动历史引用和输入框草稿。
                  「手机预览」在本机显示当前工作，可切换到模拟数据试用。单间和盲答不会出现在对话预览里。预览不会开启远程访问。
                  用真机时点「手机连接」，在电脑配置手机信任的 HTTPS 证书，选择本机私网地址和共享范围。扫码后核对两端数字，再允许此设备。关闭窗口仍保持共享。从顶部「管理共享」撤销设备或停止共享，授权最长 8 小时。
                  配对默认只读。勾选计划控制并确认后，此设备可暂停、恢复或停止本工作中电脑已批准的圆桌计划。「暂停后续」让当前步骤继续，恢复仍需遵守核验要求。完全权限计划只能在电脑端恢复。停止时会取消后续步骤并尝试中断当前运行。未收到回执时先核对执行状态。
                  要在手机上发消息，生成二维码前勾选圆桌时间线及回复摘要。扫码后核对数字，在电脑另行勾选圆桌协作并确认。手机可向一名成员发送只读消息，补充要求，回复询问，审批可用的计划建议及退回交付或复核。回复可能消耗额度并写入原有工作区。人类核验、提权和运行中的计划修改仍在电脑完成。增加权限需要重新配对。
                  「设置 → 额度与统计」可按工作、引擎和模型查近 7 天至 30 天消耗。手机端需单独勾选用量，只显示本工作的圆桌统计与成员额度。费用参考可能含估算，未返回的数据保留为空。
                  保存计划不会自动调用模型。消息上的「请复核」会另请一位成员只读检查并给出意见，复核通过不会替你验收步骤。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">按任务树执行与人类核验</div>
                <p className="text-[12.5px]">
                  在任务树点「按任务树执行」，选择成员、权限和步骤。确认启动后才会把当前房间上下文和任务树资料发给所选成员。默认只读。工作区写入限绑定目录。已开启完全权限的工作可为支持文件操作的 CLI 成员选择「完全权限 · 仅本次」，点「以完全权限开始执行」后，所选步骤可执行命令并修改工作区外文件。每步消耗模型额度。
                  AI 提交完成依据后，左侧圆勾亮起。点开步骤看依据和回复，由你勾选右侧方框「人类核验」。默认每一步都等你核验，核验通过会开始下一步。取消某一步的「等我核验」可先做下一项，你回来再核验。最后一步交付后不再派发。
                  停止执行、退回、改动计划、运行失败或缺少完成依据都会停止后续步骤。重启后完成记录保留，继续需要重新授权。停止不会撤销已经产生的文件改动。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">询问和拍板</div>
                <p className="text-[12.5px]">
                  旧问题可点「需要我决定」旁的 × 关闭提醒，只暂停计时，保留原问题，不会代你作答或授权。可从原消息恢复提醒，计时仍暂停。成员发来询问卡时，可选方案、输入其他意见或停止计时。默认普通建议等 3 分钟，超时采用推荐项并只读续接一次。重要决策等 15 分钟后暂缓，仍可回复。必须确认的事项不会自动决定。可在设置的协作选项里调整时长或关闭自动选择。续接会使用该成员的额度。
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-panel)]/50 p-3">
                <div className="mb-1 font-semibold text-[var(--text-primary)]">长任务与压缩交接</div>
                <p className="text-[12.5px]">
                  上下文进度条显示最近一次模型输入占用的空间，工作用量还包含历次调用和缓存命中。长任务结束后，输入 /compact 可预览本地摘录，或选「AI 整理」。选好成员和范围后，展开「查看将发送的文字」检查敏感内容。点击「发送并生成草稿」才调用模型，可能消耗额度或产生费用。请核对原文和未直接引用的用户消息，再确认压缩。本房间的所有成员会以这份交接重新开始，原消息仍可回看。
                  点击编号核对原文，补齐目标、限制和待办再确认。本房间所有成员都会重建会话，聊天记录保留。确认后可展开交接跳回原文。重要规则请写进黑板。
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
              新工作默认<strong>只读</strong>。在已绑定的 Git 仓库里执行写入前会自动保存快照。记录保存在本机，所选引擎会收到请求所需的材料。Windows 用当前账户保护新保存的 API Key，旧密钥及其他平台可能仍为明文。请勿分享数据目录或备份。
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
