function shortPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return trimmed.slice(0, 80);
  return parts.slice(-2).join("/").slice(0, 80);
}

function shortText(raw: unknown, max = 72): string | undefined {
  if (typeof raw !== "string") return undefined;
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > max ? oneLine.slice(0, max - 1) + "…" : oneLine;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export interface ActivitySummary {
  kind: "tool_call" | "tool_result" | "reasoning";
  label: string;
  detail?: string;
}

export function summarizeActivity(
  kind: "tool_call" | "tool_result" | "reasoning",
  rawText: string,
  redactDetail = false,
): ActivitySummary {
  if (kind === "reasoning") {
    const detail = redactDetail ? undefined : shortText(rawText, 64);
    return detail ? { kind, label: "思考中", detail } : { kind, label: "思考中" };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const v = JSON.parse(rawText);
    if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
  } catch {
    // plain tool name (e.g. openai workspace tool)
  }

  if (!parsed) {
    const name = shortText(rawText, 48) || "工具";
    const mapped = mapToolName(name, redactDetail);
    return { kind, label: mapped };
  }

  // Codex item format: { type: "command_execution" | "file_change" | "mcp_tool_call" | "web_search", ... }
  const itemType = typeof parsed.type === "string" ? parsed.type : "";
  if (itemType === "command_execution") {
    const detail = redactDetail ? undefined : shortText(parsed.command, 72);
    return { kind, label: kind === "tool_call" ? "执行命令" : "命令完成", ...(detail ? { detail } : {}) };
  }
  if (itemType === "file_change") {
    const changes = Array.isArray(parsed.changes) ? parsed.changes : [];
    const firstPath = changes.length ? shortPath(asObj(changes[0]).path) : undefined;
    const detail = redactDetail ? undefined : firstPath;
    return { kind, label: kind === "tool_call" ? "修改文件" : "修改完成", ...(detail ? { detail } : {}) };
  }
  if (itemType === "web_search") {
    const detail = redactDetail ? undefined : shortText(parsed.query, 64);
    return { kind, label: kind === "tool_call" ? "搜索网页" : "搜索完成", ...(detail ? { detail } : {}) };
  }
  if (itemType === "mcp_tool_call") {
    const detail = redactDetail ? undefined : shortText(parsed.tool ?? parsed.name, 48);
    return { kind, label: kind === "tool_call" ? "调用工具" : "工具完成", ...(detail ? { detail } : {}) };
  }

  // Gemini tool_info ({ name, parameters }) or Claude tool_use ({ type: "tool_use", name, input })
  const toolName = typeof parsed.name === "string" ? parsed.name : "";
  const params = asObj(parsed.parameters ?? parsed.input);
  const labelBase = mapToolName(toolName, redactDetail);
  const label = kind === "tool_result" ? (labelBase.startsWith("正在") ? labelBase.slice(2) + "完成" : labelBase + "完成") : labelBase;

  if (redactDetail) return { kind, label };

  const detail =
    shortText(params.toolSummary, 64) ??
    shortPath(params.Path ?? params.path ?? params.file_path ?? params.TargetFile ?? params.AbsolutePath ?? params.DirectoryPath) ??
    shortText(params.CommandLine ?? params.command ?? params.Query ?? params.query ?? params.pattern ?? params.Pattern, 72);

  return detail ? { kind, label, detail } : { kind, label };
}

function mapToolName(rawName: string, redactDetail = false): string {
  const n = rawName.toLowerCase();
  if (!n) return "调用工具";
  if (n === "read_file" || n === "view_file" || n === "read" || n === "view_file_outline" || n === "view_code_item") return "读取文件";
  if (n === "edit_file" || n === "replace_file_content" || n === "multi_replace_file_content" || n === "edit") return "修改文件";
  if (n === "write_file" || n === "write_to_file" || n === "write") return "写入文件";
  if (n === "run_command" || n === "bash" || n === "command_status" || n === "send_command_input") return "执行命令";
  if (n === "grep_search" || n === "grep" || n === "find_by_name" || n === "glob" || n === "search_files") return "检索代码";
  if (n === "list_dir" || n === "list_files" || n === "ls") return "查看目录";
  if (n === "search_web" || n === "websearch" || n === "web_search" || n === "read_url_content") return "搜索网页";
  return redactDetail ? "调用工具" : `调用 ${rawName.slice(0, 32)}`;
}
