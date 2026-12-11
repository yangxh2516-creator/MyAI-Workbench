import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { WorkflowSchema, type ApiRequest, type ApiResponse } from "@myai/shared/contracts";
import { StoreConflict, StoreNotFound } from "./db/store.ts";

const fileSchema = z.strictObject({
  workflows: z.array(WorkflowSchema),
});

const DEFAULT_WORKFLOWS: ApiResponse<"listWorkflows"> = [
  {
    id: "dev-review",
    name: "需求拆解 → 实现 → 复核",
    description: "三位 AI 按阶段接力：先拆解方案与边界，再实现，最后红队复核。",
    steps: [
      {
        title: "方案拆解与边界",
        agent_id: "gemini",
        prompt_template: "请针对以下任务给出清晰的方案拆解、关键边界与风险点：\n{topic}",
        access_mode: "read",
      },
      {
        title: "具体实现方案",
        agent_id: "codex",
        prompt_template: "请基于上一阶段拆解的方案，给出具体、可执行的实现步骤与关键代码改动：\n{topic}",
        access_mode: "read",
      },
      {
        title: "风险与边界复核",
        agent_id: "claude",
        prompt_template: "请站在严格复核者视角，针对上面提出的方案与实现逐项挑刺，列出潜在漏洞、遗漏与验证建议。",
        access_mode: "read",
      },
    ],
  },
  {
    id: "red-team-debate",
    name: "正反辩论 → 综合定案",
    description: "先立论，再专门唱反调挑漏洞，最后综合给出落地方案。",
    steps: [
      {
        title: "核心主张与方案",
        agent_id: "codex",
        prompt_template: "请针对以下问题给出你认为最优的主张、核心理由与执行路径：\n{topic}",
        access_mode: "read",
      },
      {
        title: "红队反驳与反例",
        agent_id: "gemini",
        prompt_template: "请针对上一位 AI 的方案专门挑刺：找出隐含假设、反例、成本隐患和更容易失败的地方。",
        access_mode: "read",
      },
      {
        title: "综合权衡定案",
        agent_id: "deepseek",
        prompt_template: "请综合正反双方的论点与反例，去伪存真，给出一份平衡且可直接执行的最终结论。",
        access_mode: "read",
      },
    ],
  },
  {
    id: "deep-research",
    name: "多视角深度分析",
    description: "从结构拆解到盲区补充，快速形成全面判断。",
    steps: [
      {
        title: "结构化拆解",
        agent_id: "gemini",
        prompt_template: "请从目标、关键变量、可行路径三个维度结构化分析：\n{topic}",
        access_mode: "read",
      },
      {
        title: "盲区补充与实操建议",
        agent_id: "codex",
        prompt_template: "请补充上一阶段未覆盖的实操细节、常见踩坑以及最小可行第一步。",
        access_mode: "read",
      },
    ],
  },
  {
    id: "peer-verify",
    name: "交叉审校 → 原文核验 → 定稿",
    description: "科研/工程双审模板：先独立指出问题与修正建议，再由另一引擎自行核对源码/原文决定采纳或反驳，最后汇总定稿。",
    steps: [
      {
        title: "独立初审与修正建议",
        agent_id: "gemini",
        prompt_template: "请独立审阅以下内容，列出你发现的错误、遗漏与具体修正建议，并标明出处或依据：\n{topic}",
        access_mode: "read",
      },
      {
        title: "原文/源码独立核验",
        agent_id: "claude",
        prompt_template: "禁止直接照抄上一阶段的修正建议。请自行读取相关源码、原始文档或数据口径，逐条核验上一阶段提出的每处修正是否成立，分别说明「核验通过并采纳」或「核验不成立并反驳」的依据。",
        access_mode: "read",
      },
      {
        title: "核验汇总与定稿",
        agent_id: "codex",
        prompt_template: "请基于前两轮的初审意见与原文核验结果，仅汇总已获核验支撑的修改项，列出仍存争议的条目交由人类拍板，并给出最终定稿或落地清单。",
        access_mode: "read",
      },
    ],
  },
];

function writeAtomic(path: string, text: string) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, text, { flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export class Workflows {
  private readonly file: string;
  constructor(dataDir: string) {
    this.file = join(dataDir, "workflows.json");
  }

  private load(readOnly = false): ApiResponse<"listWorkflows"> {
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return DEFAULT_WORKFLOWS.map((w) => ({ ...w, steps: w.steps.map((s) => ({ ...s })) }));
    if (!stat.isFile()) {
      if (readOnly) return [];
      throw new StoreConflict("Invalid workflows.json");
    }
    try {
      return fileSchema.parse(JSON.parse(readFileSync(this.file, "utf8"))).workflows;
    } catch {
      if (readOnly) return [];
      throw new StoreConflict("Cannot update unreadable or corrupt workflows.json");
    }
  }

  list(): ApiResponse<"listWorkflows"> {
    return this.load(true);
  }

  save(input: ApiRequest<"saveWorkflow">): ApiResponse<"saveWorkflow"> {
    const { create_only, ...raw } = input;
    const parsed = WorkflowSchema.parse(raw);
    const current = this.load(false);
    let finalWorkflow = parsed;
    if (create_only && current.some((w) => w.id === parsed.id)) {
      const used = new Set(current.map((w) => w.id));
      let nextId: string | null = null;
      for (let i = 2; i < 1000; i += 1) {
        const suffix = "-" + i;
        const candidate = parsed.id.slice(0, Math.max(1, 48 - suffix.length)) + suffix;
        if (!used.has(candidate)) {
          nextId = candidate;
          break;
        }
      }
      if (!nextId) throw new StoreConflict("流水线模板 ID 冲突");
      finalWorkflow = { ...parsed, id: nextId };
    }
    const list = current.filter((w) => w.id !== finalWorkflow.id);
    list.push(finalWorkflow);
    writeAtomic(this.file, JSON.stringify({ workflows: list }, null, 2));
    return finalWorkflow;
  }

  remove(id: string): null {
    const current = this.load(false);
    const next = current.filter((w) => w.id !== id);
    if (next.length === current.length) throw new StoreNotFound("流水线模板不存在");
    writeAtomic(this.file, JSON.stringify({ workflows: next }, null, 2));
    return null;
  }
}
