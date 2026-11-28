export interface NormalizedHookInput {
  sessionId: string;
  cwd: string;
  platform?: string;
  prompt?: string;
  toolName?: string;
  /** Exact host tool name before normalization, retained for configured exclusions. */
  nativeToolName?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  /**
   * Provider-assigned id for THIS tool call. Already honoured downstream (the
   * pending_messages dedupe index and the durable `tool_uses` side index both
   * key on it); adapters simply never forwarded it from the hook payload, so
   * only the transcript-watch path populated it. Optional everywhere: a
   * platform that omits it still ingests, it just cannot be de-duplicated.
   */
  toolUseId?: string;
  transcriptPath?: string;
  /** Claude Code SubagentStop only: the finished subagent's own transcript (agent_transcript_path). */
  agentTranscriptPath?: string;
  lastAssistantMessage?: string;
  reason?: string;
  turnId?: string;
  permissionMode?: string;
  model?: string;
  sessionSource?: "startup" | "resume" | "clear" | "compact" | "fork";
  /**
   * Claude Code SessionStart only: the file claude-mem's session-start card
   * will read the terminal banner from (src/shared/session-start-card-slot.ts).
   * Set when the card can draw; the context hook then writes the banner there
   * and sends a one-line systemMessage.
   */
  sessionStartCardFile?: string;
  /** Raw hook event name from the payload, for handlers bound to more than one event. */
  hookEventName?: string;
  filePath?: string;
  edits?: unknown[];
  agentId?: string;
  agentType?: string;
  /**
   * When the event happened at its source. Unset for a live hook: it happened
   * now, and the handler stamps the hook's clock. The transcript watcher sets
   * the line's own timestamp, or null when the line carries none. Lets the
   * worker tell new work in a deleted session from content that predates the
   * deletion (SessionStore.isBeforeSessionDeletion).
   */
  eventOccurredAtEpochMs?: number | null;
}

export interface HookResult {
  continue?: boolean;
  suppressOutput?: boolean;
  hookSpecificOutput?: {
    hookEventName: string;
    additionalContext: string;
    permissionDecision?: "allow" | "deny";
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
  };
  systemMessage?: string;
  decision?: "block" | "approve";
  reason?: string;
  exitCode?: number;
}

export interface PlatformAdapter {
  normalizeInput(raw: unknown): NormalizedHookInput;
  formatOutput(result: HookResult): unknown;
}

export interface EventHandler {
  execute(input: NormalizedHookInput): Promise<HookResult>;
}
